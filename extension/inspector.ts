//===----------------------------------------------------------------------===//
// Copyright (c) 2026, Modular Inc. All rights reserved.
//
// Licensed under the Apache License v2.0 with LLVM Exceptions:
// https://llvm.org/LICENSE.txt
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//===----------------------------------------------------------------------===//

import * as path from 'path';
import * as vscode from 'vscode';
import * as vscodelc from 'vscode-languageclient/node';
import { Logger } from './logging';
import { MojoLSPManager } from './lsp/lsp';
import { PythonEnvironmentManager } from './pyenv';

export const MOJO_INSPECTOR_SCHEME = 'mojo-inspector';

const INSPECTOR_DEBOUNCE_MS = 300;
const STATUS_REQUEST_TIMEOUT_MS = 750;

interface MojoServerStatusResult {
  health: 'ok' | 'warning' | 'error';
  quiescent: boolean;
  openDocuments: number;
  indexedFiles: number;
  indexedSymbols: number;
  lintsEnabled: boolean;
  message: string;
}

type InspectorKind =
  'parsed-ir' | 'syntax-tree' | 'comptime' | 'memory-layout' | 'package-graph';

interface InspectorEntry {
  kind: InspectorKind;
  sourceUri: vscode.Uri;
  position?: vscode.Position;
}

async function queryServerStatusWithTimeout(
  client: vscodelc.LanguageClient,
  timeoutMs: number,
): Promise<MojoServerStatusResult | undefined> {
  if (client.state !== vscodelc.State.Running) {
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      client.sendRequest<MojoServerStatusResult>('mojo/serverStatus', {}),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export class MojoInspectorProvider
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.changeEmitter.event;
  private readonly entries = new Map<string, InspectorEntry>();
  private readonly refreshTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly getLspManager: () => MojoLSPManager | undefined,
    private readonly logger: Logger,
  ) {
    // Auto-refresh open virtual inspector panes whenever the underlying Mojo
    // document is saved or modified (debounced on edits to avoid re-parse
    // thrashing on every keystroke).
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.languageId === 'mojo') {
          this.refreshForSource(doc.uri, /*immediate=*/ true);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (
          event.document.languageId === 'mojo' &&
          event.contentChanges.length > 0
        ) {
          this.refreshForSource(event.document.uri, /*immediate=*/ false);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (doc.uri.scheme === MOJO_INSPECTOR_SCHEME) {
          this.entries.delete(doc.uri.toString());
        }
      }),
    );
  }

  private refreshForSource(sourceUri: vscode.Uri, immediate: boolean) {
    const sourceKey = sourceUri.toString();
    const existingTimer = this.refreshTimers.get(sourceKey);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.refreshTimers.delete(sourceKey);
    }

    const fireAll = () => {
      for (const [virtualUriStr, entry] of this.entries) {
        if (entry.sourceUri.toString() === sourceKey) {
          this.changeEmitter.fire(vscode.Uri.parse(virtualUriStr));
        }
      }
    };

    if (immediate) {
      fireAll();
    } else {
      const timer = setTimeout(() => {
        this.refreshTimers.delete(sourceKey);
        fireAll();
      }, INSPECTOR_DEBOUNCE_MS);
      this.refreshTimers.set(sourceKey, timer);
    }
  }

  public async openInspector(kind: InspectorKind) {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'mojo') {
      vscode.window.showWarningMessage(
        'Open a Mojo file to use the Mojo Inspector.',
      );
      return;
    }

    const baseName = path.basename(editor.document.uri.fsPath || 'buffer.mojo');
    const ext = kind === 'parsed-ir' ? 'mlir' : 'md';
    // Disambiguate files sharing the same basename (e.g. multiple __init__.mojo)
    // via the encoded source URI query parameter.
    const virtualUri = vscode.Uri.parse(
      `${MOJO_INSPECTOR_SCHEME}://inspect/${kind}/${encodeURIComponent(baseName)}.${ext}?source=${encodeURIComponent(editor.document.uri.toString())}`,
    );

    this.entries.set(virtualUri.toString(), {
      kind,
      sourceUri: editor.document.uri,
      position: editor.selection.active,
    });
    this.changeEmitter.fire(virtualUri);

    const doc = await vscode.workspace.openTextDocument(virtualUri);
    await vscode.window.showTextDocument(doc, {
      viewColumn: vscode.ViewColumn.Beside,
      preserveFocus: true,
      preview: true,
    });
  }

  public async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const entry = this.entries.get(uri.toString());
    const client = this.getLspManager()?.lspClient;
    if (!entry || !client || client.state !== vscodelc.State.Running) {
      return '// Mojo language server is not running.\n';
    }

    try {
      const sourceUriStr = entry.sourceUri.toString();
      switch (entry.kind) {
        case 'parsed-ir':
          return await client.sendRequest<string>('mojo/viewParsedIR', {
            uri: sourceUriStr,
          });
        case 'syntax-tree':
          return await client.sendRequest<string>('mojo/viewSyntaxTree', {
            uri: sourceUriStr,
          });
        case 'comptime':
          return await client.sendRequest<string>(
            'mojo/viewComptimeExpansion',
            {
              textDocument: { uri: sourceUriStr },
              position: {
                line: entry.position?.line ?? 0,
                character: entry.position?.character ?? 0,
              },
            },
          );
        case 'memory-layout':
          return await client.sendRequest<string>('mojo/viewMemoryLayout', {
            uri: sourceUriStr,
          });
        case 'package-graph':
          return await client.sendRequest<string>('mojo/viewPackageGraph', {
            uri: sourceUriStr,
          });
      }
    } catch (err) {
      this.logger.lsp.error(`Mojo inspector (${entry.kind}) failed: ${err}`);
      return `// Failed to inspect ${entry.kind}: ${err}\n`;
    }
  }

  public dispose() {
    for (const timer of this.refreshTimers.values()) {
      clearTimeout(timer);
    }
    this.refreshTimers.clear();
    this.entries.clear();
    this.changeEmitter.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

export function registerMojoInspector(
  getLspManager: () => MojoLSPManager | undefined,
  getEnvManager: () => PythonEnvironmentManager | undefined,
  logger: Logger,
): vscode.Disposable {
  const provider = new MojoInspectorProvider(getLspManager, logger);
  const disposables: vscode.Disposable[] = [
    provider,
    vscode.workspace.registerTextDocumentContentProvider(
      MOJO_INSPECTOR_SCHEME,
      provider,
    ),
    vscode.commands.registerCommand('mojo.inspector.viewParsedIR', () =>
      provider.openInspector('parsed-ir'),
    ),
    vscode.commands.registerCommand('mojo.inspector.viewSyntaxTree', () =>
      provider.openInspector('syntax-tree'),
    ),
    vscode.commands.registerCommand(
      'mojo.inspector.viewComptimeExpansion',
      () => provider.openInspector('comptime'),
    ),
    vscode.commands.registerCommand('mojo.inspector.viewMemoryLayout', () =>
      provider.openInspector('memory-layout'),
    ),
    vscode.commands.registerCommand('mojo.inspector.viewPackageGraph', () =>
      provider.openInspector('package-graph'),
    ),
    vscode.commands.registerCommand('mojo.inspector.serverStatus', async () => {
      const client = getLspManager()?.lspClient;
      if (!client || client.state !== vscodelc.State.Running) {
        vscode.window.showWarningMessage(
          'Mojo Language Server is not currently running.',
        );
        return;
      }
      try {
        const status = await queryServerStatusWithTimeout(
          client,
          STATUS_REQUEST_TIMEOUT_MS,
        );
        if (!status) {
          vscode.window.showInformationMessage(
            'Mojo Language Server is running (status query timed out).',
          );
          return;
        }
        vscode.window.showInformationMessage(
          `Mojo LSP [${status.health}]: ${status.message} | Lints: ${status.lintsEnabled ? 'on' : 'off'}`,
        );
      } catch (err) {
        logger.lsp.error(`mojo/serverStatus failed: ${err}`);
        vscode.window.showWarningMessage(
          'Connected mojo-lsp-server does not support mojo/serverStatus.',
        );
      }
    }),
    vscode.commands.registerCommand('mojo.lsp.statusMenu', async () => {
      const client = getLspManager()?.lspClient;
      let statusDesc = 'Server not started';
      if (client) {
        if (client.state === vscodelc.State.Starting) {
          statusDesc = 'Starting...';
        } else if (client.state === vscodelc.State.Stopped) {
          statusDesc = 'Stopped';
        } else if (client.state === vscodelc.State.Running) {
          try {
            const status = await queryServerStatusWithTimeout(
              client,
              STATUS_REQUEST_TIMEOUT_MS,
            );
            statusDesc = status
              ? `${status.openDocuments} open, ${status.indexedFiles} indexed files, ${status.indexedSymbols} symbols`
              : 'Running';
          } catch {
            statusDesc = 'Running';
          }
        }
      }

      const items: Array<
        vscode.QuickPickItem & { action: () => Promise<void> | void }
      > = [
        {
          label: '$(refresh) Restart Mojo Language Server',
          description: statusDesc,
          action: async () => {
            await vscode.commands.executeCommand('mojo.lsp.restart');
          },
        },
        {
          label: '$(sync) Refresh Mojo SDK & Workspace',
          description: 'Re-detect pixi/venv/global Mojo SDK',
          action: () => {
            getEnvManager()?.refresh();
          },
        },
        {
          label: '$(code) View Parsed MLIR IR',
          description: 'Inspect live compiler MLIR for the active Mojo file',
          action: () => provider.openInspector('parsed-ir'),
        },
        {
          label: '$(list-tree) View Syntax Tree',
          description: 'Inspect hierarchical AST outline for the active file',
          action: () => provider.openInspector('syntax-tree'),
        },
        {
          label: '$(symbol-constant) View Comptime Expansion',
          description: 'Inspect evaluated comptime aliases and parameters',
          action: () => provider.openInspector('comptime'),
        },
        {
          label: '$(layout) View Struct Memory Layout',
          description: 'Inspect field offsets, alignment, and padding tips',
          action: () => provider.openInspector('memory-layout'),
        },
        {
          label: '$(type-hierarchy) View Package Dependency Graph',
          description: 'Generate Mermaid import graph for the workspace',
          action: () => provider.openInspector('package-graph'),
        },
        {
          label: '$(output) Open Mojo LSP Logs',
          description: 'Show Mojo Language Server output channel',
          action: () => {
            logger.lsp.show();
          },
        },
      ];

      const picked = await vscode.window.showQuickPick(items, {
        title: 'Mojo Language Server',
        placeHolder: 'Select an action or compiler inspector view',
      });
      if (picked) {
        try {
          await picked.action();
        } catch (err) {
          logger.lsp.error(`Status menu action failed: ${err}`);
        }
      }
    }),
  ];

  return vscode.Disposable.from(...disposables);
}
