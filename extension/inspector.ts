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
import { Logger } from './logging';
import { MojoLSPManager } from './lsp/lsp';
import { PythonEnvironmentManager } from './pyenv';

export const MOJO_INSPECTOR_SCHEME = 'mojo-inspector';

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

export class MojoInspectorProvider
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.changeEmitter.event;
  private readonly entries = new Map<string, InspectorEntry>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly getLspManager: () => MojoLSPManager | undefined,
    private readonly logger: Logger,
  ) {
    // Auto-refresh open virtual inspector panes whenever the underlying Mojo
    // document changes or is saved.
    this.disposables.push(
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.languageId === 'mojo') {
          this.refreshForSource(doc.uri);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document.languageId === 'mojo') {
          this.refreshForSource(event.document.uri);
        }
      }),
    );
  }

  private refreshForSource(sourceUri: vscode.Uri) {
    const sourceKey = sourceUri.toString();
    for (const [virtualUriStr, entry] of this.entries) {
      if (entry.sourceUri.toString() === sourceKey) {
        this.changeEmitter.fire(vscode.Uri.parse(virtualUriStr));
      }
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
    const virtualUri = vscode.Uri.parse(
      `${MOJO_INSPECTOR_SCHEME}://inspect/${kind}/${encodeURIComponent(baseName)}.${ext}`,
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
    if (!entry || !client) {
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
      if (!client) {
        vscode.window.showWarningMessage(
          'Mojo Language Server is not currently running.',
        );
        return;
      }
      try {
        const status = await client.sendRequest<MojoServerStatusResult>(
          'mojo/serverStatus',
          {},
        );
        vscode.window.showInformationMessage(
          `Mojo LSP [${status.health}]: ${status.message} | Lints: ${status.lintsEnabled ? 'on' : 'off'}`,
        );
      } catch (err) {
        logger.lsp.error(`mojo/serverStatus failed: ${err}`);
      }
    }),
    vscode.commands.registerCommand('mojo.lsp.statusMenu', async () => {
      const client = getLspManager()?.lspClient;
      let statusDesc = 'Server not running';
      if (client) {
        try {
          const status = await client.sendRequest<MojoServerStatusResult>(
            'mojo/serverStatus',
            {},
          );
          statusDesc = `${status.openDocuments} open, ${status.indexedFiles} indexed files, ${status.indexedSymbols} symbols`;
        } catch {
          statusDesc = 'Running';
        }
      }

      const items: Array<vscode.QuickPickItem & { action: () => void }> = [
        {
          label: '$(refresh) Restart Mojo Language Server',
          description: statusDesc,
          action: () => {
            void vscode.commands.executeCommand('mojo.lsp.restart');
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
          action: () => {
            void provider.openInspector('parsed-ir');
          },
        },
        {
          label: '$(list-tree) View Syntax Tree',
          description: 'Inspect hierarchical AST outline for the active file',
          action: () => {
            void provider.openInspector('syntax-tree');
          },
        },
        {
          label: '$(symbol-constant) View Comptime Expansion',
          description: 'Inspect evaluated comptime aliases and parameters',
          action: () => {
            void provider.openInspector('comptime');
          },
        },
        {
          label: '$(layout) View Struct Memory Layout',
          description: 'Inspect field offsets, alignment, and padding tips',
          action: () => {
            void provider.openInspector('memory-layout');
          },
        },
        {
          label: '$(type-hierarchy) View Package Dependency Graph',
          description: 'Generate Mermaid import graph for the workspace',
          action: () => {
            void provider.openInspector('package-graph');
          },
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
      picked?.action();
    }),
  ];

  return vscode.Disposable.from(...disposables);
}
