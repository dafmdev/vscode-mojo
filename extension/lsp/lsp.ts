//===----------------------------------------------------------------------===//
// Copyright (c) 2025, Modular Inc. All rights reserved.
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

import * as vscode from 'vscode';
import * as vscodelc from 'vscode-languageclient/node';

import * as config from '../utils/config';
import { substituteVariables } from '../utils/vscodeVariables';
import { CrashCapObserver } from './crashCapObserver';
import {
  extractSignatureFromMojoDoc,
  shouldAddCallParentheses,
} from './completionHelpers';
import { DisposableContext } from '../utils/disposableContext';
import { Mutex } from 'async-mutex';
import { Subject } from 'rxjs';
import { Logger } from '../logging';
import { LSPRecorder } from './recorder';
import { Optional } from '../types';
import { PythonEnvironmentManager, SDK } from '../pyenv';
import { SDKStatusBar } from '../statusBar';

/**
 *  This class manages the LSP clients.
 */
export class MojoLSPManager extends DisposableContext {
  private extensionContext: vscode.ExtensionContext;
  private envManager: PythonEnvironmentManager;
  public lspClient: Optional<vscodelc.LanguageClient>;
  public lspClientChanges = new Subject<Optional<vscodelc.LanguageClient>>();
  private logger: Logger;
  private recorder: Optional<LSPRecorder>;
  private statusBarItem: Optional<vscode.StatusBarItem>;
  private statusBar: SDKStatusBar;
  private attachDebugger: boolean = false;
  private restartMutex = new Mutex();
  private lastSdkPath?: string;
  /// Set when the language client's error handler hits the crash cap and
  /// returns DoNotRestart. Cleared on the next transition to Starting or
  /// Running so a manual restart (or a successful auto-recovery) drops the
  /// "(repeated crashes)" qualifier from the status bar automatically.
  private lspCappedOut: boolean = false;

  constructor(
    envManager: PythonEnvironmentManager,
    extensionContext: vscode.ExtensionContext,
    logger: Logger,
    statusBar: SDKStatusBar,
  ) {
    super();

    this.envManager = envManager;
    this.extensionContext = extensionContext;
    this.logger = logger;
    this.statusBar = statusBar;
  }

  async activate() {
    this.pushSubscription(
      vscode.commands.registerCommand('mojo.lsp.restart', async () => {
        await this.restartMutex.runExclusive(async () => {
          // Wait for the language server to stop gracefully when running.
          // Calling stop() when Stopped or Starting throws in
          // vscode-languageclient.
          if (
            this.lspClient &&
            this.lspClient.state === vscodelc.State.Running
          ) {
            await this.lspClient.stop().catch(() => {
              // Ignore shutdown errors during restart.
            });
          }

          this.dispose();
          this.lspClient = undefined;
          this.lastSdkPath = undefined;
          await this.activate();
        });
      }),
    );

    this.pushSubscription(
      vscode.commands.registerCommand('mojo.lsp.stop', async () => {
        if (this.lspClient && this.lspClient.state === vscodelc.State.Running) {
          await this.lspClient.stop().catch(() => {
            // Ignore shutdown errors.
          });
          // We do not set lspClient to undefined, as this would trigger
          // restarting the client when a new mojo file is opened.
        }
      }),
    );

    this.pushSubscription(
      vscode.commands.registerTextEditorCommand(
        'mojo.lsp.dumpParsedIR',
        async (textEditor) => {
          if (!this.lspClient) {
            vscode.window.showWarningMessage(
              'Mojo LSP server is not currently running.',
            );
            return;
          }

          await this.lspClient.sendNotification('mojo/emitParsedIR', {
            uri: textEditor.document.uri.toString(),
          });
        },
      ),
    );

    if (
      this.extensionContext.extensionMode == vscode.ExtensionMode.Development ||
      this.extensionContext.extensionMode == vscode.ExtensionMode.Test
    ) {
      this.pushSubscription(
        vscode.commands.registerCommand('mojo.lsp.debug', async () => {
          if (this.lspClient) {
            await this.lspClient.stop();
          }

          this.attachDebugger = true;

          this.dispose();
          this.lspClient = undefined;
          await this.activate();
        }),
      );
    }

    this.statusBarItem = vscode.window.createStatusBarItem(
      'lsp-recording-state',
      vscode.StatusBarAlignment.Right,
    );
    this.statusBarItem.text = 'Mojo LSP $(record)';
    this.statusBarItem.backgroundColor = new vscode.ThemeColor(
      'statusBarItem.warningBackground',
    );
    this.statusBarItem.command = 'mojo.lsp.stopRecord';
    this.pushSubscription(this.statusBarItem);

    this.pushSubscription(
      vscode.commands.registerCommand('mojo.lsp.startRecord', async () => {
        if (this.recorder) {
          this.recorder.dispose();
        }

        if (
          !vscode.workspace.workspaceFolders ||
          vscode.workspace.workspaceFolders.length == 0
        ) {
          return;
        }
        const workspaceFolder = vscode.workspace.workspaceFolders[0];
        const recordPath = vscode.Uri.joinPath(
          workspaceFolder.uri,
          'mojo-lsp-recording.jsonl',
        );

        this.recorder = new LSPRecorder(recordPath.fsPath);
        this.pushSubscription(this.recorder);

        vscode.window
          .showInformationMessage(
            `Started recording language server session to ${recordPath}.`,
            'Stop',
            'Open',
          )
          .then((action) => {
            switch (action) {
              case 'Open':
                return vscode.commands.executeCommand(
                  'vscode.open',
                  recordPath,
                );
              case 'Stop':
                return vscode.commands.executeCommand('mojo.lsp.stopRecord');
            }
          });

        this.statusBarItem!.tooltip = `Recording Mojo LSP session to ${recordPath}`;
        this.statusBarItem!.show();
      }),
    );

    this.pushSubscription(
      vscode.commands.registerCommand('mojo.lsp.stopRecord', async () => {
        if (!this.recorder) {
          return;
        }

        this.recorder!.dispose();
        this.recorder = undefined;
        this.statusBarItem!.hide();
      }),
    );

    const isMethodNotFound = (err: unknown): boolean =>
      typeof err === 'object' &&
      err !== null &&
      (err as { code?: number }).code === -32601;

    const getRunningClient = (): vscodelc.LanguageClient | undefined => {
      if (this.lspClient && this.lspClient.state === vscodelc.State.Running) {
        return this.lspClient;
      }
      return undefined;
    };

    const openLocationsFromLsp = async (
      method: string,
      emptyMessage: string,
    ) => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== 'mojo') {
        return;
      }
      const client = getRunningClient();
      if (!client) {
        vscode.window.showWarningMessage(
          'Mojo Language Server is not running.',
        );
        return;
      }
      try {
        const rawLocations = await client.sendRequest<vscodelc.Location[]>(
          method,
          {
            textDocument: { uri: editor.document.uri.toString() },
            position: editor.selection.active,
          },
        );
        if (!rawLocations || rawLocations.length === 0) {
          vscode.window.showInformationMessage(emptyMessage);
          return;
        }
        const converter = client.protocol2CodeConverter;
        const locations = rawLocations.map((loc) => converter.asLocation(loc));
        if (locations.length === 1) {
          const doc = await vscode.workspace.openTextDocument(locations[0].uri);
          await vscode.window.showTextDocument(doc, {
            selection: locations[0].range,
          });
        } else {
          await vscode.commands.executeCommand(
            'editor.action.peekLocations',
            editor.document.uri,
            editor.selection.active,
            locations,
            'peek',
          );
        }
      } catch (err) {
        this.logger.lsp.error(`${method} failed: ${err}`);
        if (isMethodNotFound(err)) {
          vscode.window.showWarningMessage(
            `The connected mojo-lsp-server does not support ${method}.`,
          );
        }
      }
    };

    this.pushSubscription(
      vscode.commands.registerCommand('mojo.navigation.parentModule', () =>
        openLocationsFromLsp(
          'mojo/parentModule',
          'No parent Mojo package (__init__.mojo) found.',
        ),
      ),
    );

    this.pushSubscription(
      vscode.commands.registerCommand('mojo.navigation.relatedTests', () =>
        openLocationsFromLsp(
          'mojo/relatedTests',
          'No related Mojo tests found for the symbol under cursor.',
        ),
      ),
    );

    const applyLspTextEdits = async (
      editor: vscode.TextEditor,
      rawEdits: Array<{
        range: {
          start: { line: number; character: number };
          end: { line: number; character: number };
        };
        newText: string;
      }>,
    ) => {
      if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
        return;
      }
      const wsEdit = new vscode.WorkspaceEdit();
      for (const e of rawEdits) {
        wsEdit.replace(
          editor.document.uri,
          new vscode.Range(
            new vscode.Position(e.range.start.line, e.range.start.character),
            new vscode.Position(e.range.end.line, e.range.end.character),
          ),
          e.newText,
        );
      }
      await vscode.workspace.applyEdit(wsEdit);
    };

    this.pushSubscription(
      vscode.commands.registerCommand('mojo.editing.joinLines', async () => {
        const editor = vscode.window.activeTextEditor;
        const client = getRunningClient();
        if (!editor || editor.document.languageId !== 'mojo' || !client) {
          return;
        }
        try {
          const edits = await client.sendRequest<
            Array<{
              range: {
                start: { line: number; character: number };
                end: { line: number; character: number };
              };
              newText: string;
            }>
          >('mojo/joinLines', {
            textDocument: { uri: editor.document.uri.toString() },
            ranges: editor.selections.map((s) => ({
              start: { line: s.start.line, character: s.start.character },
              end: { line: s.end.line, character: s.end.character },
            })),
          });
          await applyLspTextEdits(editor, edits);
        } catch (err) {
          this.logger.lsp.error(`mojo/joinLines failed: ${err}`);
          if (isMethodNotFound(err)) {
            vscode.window.showWarningMessage(
              'The connected mojo-lsp-server does not support mojo/joinLines.',
            );
          }
        }
      }),
    );

    const runMoveItem = async (direction: 'up' | 'down') => {
      const editor = vscode.window.activeTextEditor;
      const client = getRunningClient();
      if (!editor || editor.document.languageId !== 'mojo' || !client) {
        return;
      }
      try {
        const sel = editor.selection;
        const edits = await client.sendRequest<
          Array<{
            range: {
              start: { line: number; character: number };
              end: { line: number; character: number };
            };
            newText: string;
          }>
        >('mojo/moveItem', {
          textDocument: { uri: editor.document.uri.toString() },
          range: {
            start: { line: sel.start.line, character: sel.start.character },
            end: { line: sel.end.line, character: sel.end.character },
          },
          direction,
        });
        await applyLspTextEdits(editor, edits);
      } catch (err) {
        this.logger.lsp.error(`mojo/moveItem (${direction}) failed: ${err}`);
        if (isMethodNotFound(err)) {
          vscode.window.showWarningMessage(
            'The connected mojo-lsp-server does not support mojo/moveItem.',
          );
        }
      }
    };

    this.pushSubscription(
      vscode.commands.registerCommand('mojo.editing.moveItemUp', () =>
        runMoveItem('up'),
      ),
    );
    this.pushSubscription(
      vscode.commands.registerCommand('mojo.editing.moveItemDown', () =>
        runMoveItem('down'),
      ),
    );

    this.pushSubscription(
      vscode.commands.registerCommand(
        'mojo.editing.matchingBrace',
        async () => {
          const editor = vscode.window.activeTextEditor;
          const client = getRunningClient();
          if (!editor || editor.document.languageId !== 'mojo' || !client) {
            return;
          }
          try {
            const positions = await client.sendRequest<
              Array<{ line: number; character: number }>
            >('mojo/matchingBrace', {
              textDocument: { uri: editor.document.uri.toString() },
              positions: editor.selections.map((s) => ({
                line: s.active.line,
                character: s.active.character,
              })),
            });
            if (Array.isArray(positions) && positions.length > 0) {
              editor.selections = positions.map((p) => {
                const pos = new vscode.Position(p.line, p.character);
                return new vscode.Selection(pos, pos);
              });
              editor.revealRange(editor.selection);
            }
          } catch (err) {
            this.logger.lsp.error(`mojo/matchingBrace failed: ${err}`);
            if (isMethodNotFound(err)) {
              vscode.window.showWarningMessage(
                'The connected mojo-lsp-server does not support mojo/matchingBrace.',
              );
            }
          }
        },
      ),
    );

    const normalizeToLocations = (
      raw: Array<vscode.Location | vscode.LocationLink> | undefined,
    ): vscode.Location[] => {
      if (!Array.isArray(raw)) {
        return [];
      }
      return raw.map((item) =>
        'targetUri' in item
          ? new vscode.Location(
              item.targetUri,
              item.targetSelectionRange ?? item.targetRange,
            )
          : item,
      );
    };

    this.pushSubscription(
      vscode.commands.registerCommand(
        'mojo.showReferences',
        async (
          uriArg?: vscode.Uri | string,
          line?: number,
          character?: number,
        ) => {
          if (
            uriArg === undefined ||
            typeof line !== 'number' ||
            typeof character !== 'number'
          ) {
            return;
          }
          const uri =
            typeof uriArg === 'string' ? vscode.Uri.parse(uriArg) : uriArg;
          const pos = new vscode.Position(line, character);
          const locations = await vscode.commands.executeCommand<
            vscode.Location[]
          >('vscode.executeReferenceProvider', uri, pos);
          await vscode.commands.executeCommand(
            'editor.action.showReferences',
            uri,
            pos,
            locations ?? [],
          );
        },
      ),
    );

    this.pushSubscription(
      vscode.commands.registerCommand(
        'mojo.showImplementations',
        async (
          uriArg?: vscode.Uri | string,
          line?: number,
          character?: number,
        ) => {
          if (
            uriArg === undefined ||
            typeof line !== 'number' ||
            typeof character !== 'number'
          ) {
            return;
          }
          const uri =
            typeof uriArg === 'string' ? vscode.Uri.parse(uriArg) : uriArg;
          const pos = new vscode.Position(line, character);
          const raw = await vscode.commands.executeCommand<
            Array<vscode.Location | vscode.LocationLink>
          >('vscode.executeImplementationProvider', uri, pos);
          await vscode.commands.executeCommand(
            'editor.action.showReferences',
            uri,
            pos,
            normalizeToLocations(raw),
          );
        },
      ),
    );

    vscode.workspace.textDocuments.forEach((doc) =>
      this.tryStartLanguageClient(doc),
    );
    this.pushSubscription(
      vscode.workspace.onDidOpenTextDocument((doc) =>
        this.tryStartLanguageClient(doc),
      ),
    );

    this.pushSubscription(
      this.envManager.onEnvironmentChange(async () => {
        const sdk = await this.envManager.getActiveSDK();
        if (this.lspClient && sdk?.lspPath === this.lastSdkPath) {
          return;
        }
        this.logger.info('Restarting language server due to SDK change');
        await vscode.commands.executeCommand('mojo.lsp.restart');
      }),
    );

    this.pushSubscription(
      vscode.workspace.onDidChangeConfiguration(async (event) => {
        const lspConfigChanged =
          event.affectsConfiguration('mojo.lsp.path') ||
          event.affectsConfiguration('mojo.lsp.includeDirs') ||
          event.affectsConfiguration('mojo.lsp.checkDocstrings') ||
          event.affectsConfiguration('mojo.lsp.logLevel') ||
          event.affectsConfiguration('mojo.lsp.extraArgs') ||
          event.affectsConfiguration('mojo.lsp.extraEnv') ||
          event.affectsConfiguration('mojo.lint.enable');
        if (!lspConfigChanged || !this.lspClient) {
          return;
        }
        const action = config.get<string>(
          'onSettingsChanged',
          undefined,
          'prompt',
        );
        if (action === 'ignore') {
          return;
        }
        if (action === 'restart') {
          await vscode.commands.executeCommand('mojo.lsp.restart');
          return;
        }
        const choice = await vscode.window.showInformationMessage(
          'Mojo LSP settings changed. Restart the Mojo LSP server to apply?',
          'Restart LSP',
          'Ignore',
        );
        if (choice === 'Restart LSP') {
          await vscode.commands.executeCommand('mojo.lsp.restart');
        }
      }),
    );
  }

  async tryStartLanguageClient(doc: vscode.TextDocument): Promise<void> {
    if (doc.languageId !== 'mojo') {
      return;
    }

    const sdk = await this.envManager.getActiveSDK();

    if (!sdk) {
      // SDK detection failed for an actively-opened Mojo file. Start
      // watching for newly-discovered pixi envs so a mid-session
      // `pixi add mojo` is picked up automatically.
      this.envManager.watchForEnvDiscoveryIfNeeded();
      return;
    }

    if (this.lspClient !== undefined) {
      return;
    }

    const includeDirs = config.get<string[]>(
      'lsp.includeDirs',
      /*workspaceFolder=*/ undefined,
      [],
    );
    const lspClient = this.activateLanguageClient(sdk, includeDirs);
    this.lspClient = lspClient;
    this.lastSdkPath = sdk.lspPath;
    this.lspClientChanges.next(lspClient);

    // Forward LSP state transitions to the status bar.
    this.statusBar.updateLsp(lspClient.state, this.lspCappedOut);
    this.pushSubscription(
      lspClient.onDidChangeState((event) => {
        if (
          event.newState === vscodelc.State.Starting ||
          event.newState === vscodelc.State.Running
        ) {
          this.lspCappedOut = false;
        }
        this.statusBar.updateLsp(event.newState, this.lspCappedOut);
      }),
    );

    this.pushSubscription(
      new vscode.Disposable(() => {
        if (lspClient.state === vscodelc.State.Running) {
          void lspClient.stop().catch(() => {
            // Ignore shutdown errors on dispose.
          });
        }
        void lspClient.dispose();
        this.lspClientChanges.next(undefined);
        this.statusBar.updateLsp(undefined);
      }),
    );
  }

  /**
   * Create a new language server.
   */
  activateLanguageClient(
    sdk: SDK,
    includeDirs: string[],
  ): vscodelc.LanguageClient {
    this.logger.lsp.info('Activating language client');

    const defaultWorkspaceFolder = vscode.workspace.workspaceFolders?.[0];
    const serverArgs: string[] = [];

    for (const includeDir of includeDirs) {
      serverArgs.push(
        '-I',
        substituteVariables(includeDir, defaultWorkspaceFolder),
      );
    }

    const checkDocstrings = config.get<boolean>(
      'lsp.checkDocstrings',
      /*workspaceFolder=*/ undefined,
      false,
    );
    if (checkDocstrings) {
      serverArgs.push('--check-docstrings');
    }

    const logLevel = config.get<string>(
      'lsp.logLevel',
      /*workspaceFolder=*/ undefined,
      'info',
    );
    if (logLevel && ['error', 'info', 'verbose'].includes(logLevel)) {
      serverArgs.push(`--log=${logLevel}`);
    }

    const extraArgs = config.get<string[]>(
      'lsp.extraArgs',
      /*workspaceFolder=*/ undefined,
      [],
    );
    if (extraArgs.length > 0) {
      serverArgs.push(...extraArgs);
    }

    if (this.attachDebugger) {
      serverArgs.push('--attach-debugger-on-startup');
    }

    const customLspPath = substituteVariables(
      config.get<string>('lsp.path', /*workspaceFolder=*/ undefined, '').trim(),
      defaultWorkspaceFolder,
    );
    const lspExecutable =
      customLspPath.length > 0 ? customLspPath : sdk.lspPath;

    const rawExtraEnv = config.get<Record<string, string>>(
      'lsp.extraEnv',
      /*workspaceFolder=*/ undefined,
      {},
    );
    const extraEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawExtraEnv)) {
      if (typeof value === 'string') {
        extraEnv[key] = substituteVariables(value, defaultWorkspaceFolder);
      }
    }

    const serverOptions: vscodelc.ServerOptions = {
      command: lspExecutable,
      args: serverArgs,
      options: {
        env: {
          ...process.env,
          ...sdk.getProcessEnv(),
          ...extraEnv,
        },
      },
    };

    // Observer for the library's crash-restart cap. The status bar reads
    // `lspCappedOut` on the next state transition, but the cap decision
    // itself isn't surfaced via state events, so we have to listen to the
    // error handler directly.
    const crashCapObserver = new CrashCapObserver(() => {
      this.lspCappedOut = true;
      this.statusBar.updateLsp(vscodelc.State.Stopped, true);
    });

    const lintEnabled = config.get<boolean>(
      'lint.enable',
      defaultWorkspaceFolder,
      true,
    );

    const mojoFileWatcher = vscode.workspace.createFileSystemWatcher(
      '**/*.{mojo,🔥,ipynb}',
    );
    this.pushSubscription(mojoFileWatcher);

    // Configure the client options.
    const clientOptions: vscodelc.LanguageClientOptions = {
      errorHandler: crashCapObserver,
      initializationOptions: {
        lint: {
          enable: lintEnabled,
        },
      },
      // All Mojo documents are served by a single language server; multiple
      // SDKs running concurrently is not supported.
      documentSelector: [
        {
          language: 'mojo',
        },
        {
          scheme: 'vscode-notebook-cell',
          language: 'mojo',
        },
      ],
      synchronize: {
        // Notify the server about file changes following the given file
        // pattern.
        fileEvents: mojoFileWatcher,
      },
      outputChannel: this.logger.lsp.outputChannel,

      // Don't switch to output window when the server returns output.
      revealOutputChannelOn: vscodelc.RevealOutputChannelOn.Never,
    };

    clientOptions.middleware = {
      sendRequest: (method, param, token, next) => {
        if (this.recorder) {
          return this.recorder.sendRequest(method, param, token, next);
        } else {
          return next(method, param, token);
        }
      },
      sendNotification: (method, next, param) => {
        if (this.recorder) {
          return this.recorder.sendNotification(method, next, param);
        } else {
          return next(method, param);
        }
      },
      async provideCodeLenses(document, token, next) {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(
          document.uri,
        );
        if (!config.get<boolean>('codeLens.enabled', workspaceFolder, true)) {
          return [];
        }
        const lenses = await next(document, token);
        if (!Array.isArray(lenses)) {
          return lenses;
        }
        // Normalize string URI arguments emitted by mojo-lsp-server into
        // vscode.Uri objects for client Run/Debug/Test commands.
        const uriCommands = new Set([
          'mojo.file.run',
          'mojo.file.debug',
          'mojo.test.runSingle',
          'mojo.test.debugSingle',
          'mojo.showReferences',
          'mojo.showImplementations',
        ]);
        for (const lens of lenses) {
          if (
            lens.command &&
            uriCommands.has(lens.command.command) &&
            Array.isArray(lens.command.arguments) &&
            typeof lens.command.arguments[0] === 'string'
          ) {
            lens.command.arguments[0] = vscode.Uri.parse(
              lens.command.arguments[0],
            );
          }
        }
        return lenses;
      },
      // Keep extension/formatter.ts as the single authoritative VS Code
      // formatter so mojo.formatting.{provider,lineLength,args} are always
      // respected without duplicate DocumentFormattingEditProviders.
      provideDocumentFormattingEdits() {
        return undefined;
      },
      async provideCompletionItem(document, position, context, token, next) {
        const result = await next(document, position, context, token);
        if (!result) {
          return result;
        }

        const items = Array.isArray(result) ? result : result.items;
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(
          document.uri,
        );
        const addCallParens = config.get<boolean>(
          'completion.addCallParentheses',
          workspaceFolder,
          true,
        );
        const lineText = document.lineAt(position.line).text;
        const canAddParens =
          addCallParens &&
          shouldAddCallParentheses(lineText, position.character);

        for (const item of items) {
          const docString =
            typeof item.documentation === 'string'
              ? item.documentation
              : item.documentation?.value;

          const extracted = docString
            ? extractSignatureFromMojoDoc(docString)
            : undefined;

          if (!item.detail && extracted) {
            item.detail = extracted.detail;
          }

          const isCallable =
            item.kind === vscode.CompletionItemKind.Function ||
            item.kind === vscode.CompletionItemKind.Method;

          if (
            canAddParens &&
            isCallable &&
            item.insertText === undefined &&
            item.textEdit === undefined
          ) {
            const label =
              typeof item.label === 'string' ? item.label : item.label.label;
            // Don't wrap dunder names or already-parenthesized labels.
            if (!label.includes('(') && !label.startsWith('__')) {
              if (extracted && !extracted.hasArgs) {
                item.insertText = new vscode.SnippetString(`${label}()$0`);
              } else {
                item.insertText = new vscode.SnippetString(`${label}($0)`);
                item.command = {
                  command: 'editor.action.triggerParameterHints',
                  title: 'Trigger Parameter Hints',
                };
              }
            }
          }
        }

        return result;
      },
      async handleDiagnostics(uri, diagnostics, next) {
        if (
          config.get<boolean>(
            'lsp.suppress.diagnostics.in.docstring',
            /*workspaceFolder=*/ undefined,
            false,
          )
        ) {
          const document = await vscode.workspace.openTextDocument(uri);
          const foldingRanges = await vscode.commands.executeCommand<
            vscode.FoldingRange[]
          >('vscode.executeFoldingRangeProvider', uri);
          const docstringRanges = foldingRanges.filter((r) => {
            return document.lineAt(r.start).text.trimStart().startsWith('"""');
          });
          diagnostics = diagnostics.filter((d) => {
            for (let index = 0; index < docstringRanges.length; index++) {
              const range = docstringRanges[index];
              if (
                d.range.start.line > range.start &&
                d.range.end.line < range.end
              ) {
                return false;
              }
            }
            return true;
          });
        }
        next(uri, diagnostics);
      },
    };

    // Create the language client and start the client.
    const languageClient = new vscodelc.LanguageClient(
      'mojo-lsp',
      'Mojo Language Client',
      serverOptions,
      clientOptions,
    );
    crashCapObserver.setInner(languageClient.createDefaultErrorHandler());

    this.logger.lsp.info(
      `Launching Language Server '${lspExecutable}' with options:`,
      serverArgs,
    );
    this.logger.lsp.info('Launching Language Server');
    // We intentionally don't await the `start` so that we can cancelling it
    // during a long initialization, which can happen when in debug mode.
    languageClient.start();
    return languageClient;
  }
}
