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

import { execFile } from 'child_process';
import { promisify } from 'util';
import { quote, parse } from 'shell-quote';
import * as vscode from 'vscode';
import { DisposableContext } from '../utils/disposableContext';
import * as path from 'path';
import * as config from '../utils/config';
import { substituteVariables } from '../utils/vscodeVariables';
import { MojoDebugConfiguration } from '../debug/debug';
import md5 from 'md5';
import { Optional } from '../types';
import { PythonEnvironmentManager, SDK } from '../pyenv';

const execFileAsync = promisify(execFile);

type FileArgs = {
  runArgs: string[];
  buildArgs: string[];
};

/**
 * This class provides a manager for executing and debugging mojo files.
 */
class ExecutionManager extends DisposableContext {
  readonly envManager: PythonEnvironmentManager;
  private context: vscode.ExtensionContext;

  constructor(
    sdkManager: PythonEnvironmentManager,
    context: vscode.ExtensionContext,
  ) {
    super();

    this.envManager = sdkManager;
    this.context = context;
    this.activateRunCommands();
  }

  private getFileArgsKey(path: string): string {
    return `file.args.${path}`;
  }

  private getFileArgs(path: string): FileArgs {
    return this.context.globalState.get<FileArgs>(this.getFileArgsKey(path), {
      runArgs: [],
      buildArgs: [],
    });
  }

  private getBuildArgs(path: string): string[] {
    return this.getFileArgs(path).buildArgs;
  }

  private async setBuildArgs(path: string, args: string): Promise<void> {
    const fileArgs = this.getFileArgs(path);
    fileArgs.buildArgs = parse(args).filter(
      (x): x is string => typeof x === 'string',
    );
    return this.context.globalState.update(this.getFileArgsKey(path), fileArgs);
  }

  private getRunArgs(path: string): string[] {
    return this.getFileArgs(path).runArgs;
  }

  private async setRunArgs(path: string, args: string): Promise<void> {
    const fileArgs = this.getFileArgs(path);
    fileArgs.runArgs = parse(args).filter(
      (x): x is string => typeof x === 'string',
    );
    return this.context.globalState.update(this.getFileArgsKey(path), fileArgs);
  }

  private normalizeUri(file?: vscode.Uri | string): vscode.Uri | undefined {
    if (typeof file === 'string') {
      return vscode.Uri.parse(file);
    }
    return file;
  }

  /**
   * Activate the run commands, used for executing and debugging mojo files.
   */
  activateRunCommands() {
    const cmd = 'mojo.file.run';
    this.pushSubscription(
      vscode.commands.registerCommand(cmd, (file?: vscode.Uri | string) => {
        this.executeFileInTerminal(this.normalizeUri(file));
        return true;
      }),
    );

    this.pushSubscription(
      vscode.commands.registerCommand(
        'mojo.file.build',
        (file?: vscode.Uri) => {
          this.buildFileInTerminal(file);
          return true;
        },
      ),
    );

    this.pushSubscription(
      vscode.commands.registerCommand(
        'mojo.package.precompile',
        (target?: vscode.Uri) => {
          this.precompilePackage(target);
          return true;
        },
      ),
    );

    this.pushSubscription(
      vscode.commands.registerCommand(
        'mojo.doc.generate',
        (file?: vscode.Uri) => {
          this.generateDocsInTerminal(file);
          return true;
        },
      ),
    );

    this.pushSubscription(
      vscode.commands.registerCommand('mojo.repl.open', () => {
        this.openRepl();
        return true;
      }),
    );

    this.pushSubscription(
      vscode.commands.registerCommand('mojo.cache.clear', () => {
        return this.clearCompileCache();
      }),
    );

    for (const cmd of ['mojo.file.debug', 'mojo.file.debug-in-terminal']) {
      this.pushSubscription(
        vscode.commands.registerCommand(cmd, (file?: vscode.Uri | string) => {
          this.debugFile(
            this.normalizeUri(file) as vscode.Uri,
            /*runInTerminal=*/ cmd === 'mojo.file.debug-in-terminal',
          );
          return true;
        }),
      );
    }
    this.pushSubscription(
      vscode.commands.registerCommand(
        'mojo.file.set-args',
        async (file: vscode.Uri) => {
          const setBuildArgs = 'Set Build Arguments';
          const setRunArgs = 'Set Run Arguments';
          const option = await vscode.window.showQuickPick(
            [setBuildArgs, setRunArgs],
            {
              title: 'Select the arguments you want to configure',
              placeHolder:
                'This will affect `Run Mojo File`, `Debug Mojo File` and similar actions.',
            },
          );

          if (option === setBuildArgs) {
            const buildArgs = quote(this.getBuildArgs(file.fsPath));

            const newValue = await vscode.window.showInputBox({
              placeHolder: 'Enter the arguments as if within a shell.',
              title: 'Enter the build arguments for the compiler',
              value: buildArgs.length === 0 ? undefined : buildArgs,
            });
            if (newValue !== undefined) {
              await this.setBuildArgs(file.fsPath, newValue);
            }
          } else if (option === setRunArgs) {
            const runArgs = quote(this.getRunArgs(file.fsPath));

            const newValue = await vscode.window.showInputBox({
              placeHolder: 'Enter the arguments as if within a shell.',
              title: 'Enter the run arguments for the final executable',
              value: runArgs.length === 0 ? undefined : runArgs,
            });
            if (newValue !== undefined) {
              await this.setRunArgs(file.fsPath, newValue);
            }
          }
          return true;
        },
      ),
    );
  }

  /**
   * Execute the current file in a terminal.
   *
   * @param options Options to consider when executing the file.
   */
  async executeFileInTerminal(file: Optional<vscode.Uri>) {
    const doc = await this.getDocumentToExecute(file);

    if (!doc) {
      return;
    }

    // Find the config for processing this file.
    const sdk = await this.envManager.getActiveSDK();

    if (!sdk) {
      vscode.window.showErrorMessage(
        'No Mojo SDK found. Please configure a Mojo environment first.',
      );
      return;
    }

    // Execute the file.
    const includeArgs = this.getIncludeDirArgs(doc.uri);
    const terminal = this.getTerminalForFile(doc, sdk);
    terminal.show();
    terminal.sendText(
      quote([
        sdk.mojoPath,
        'run',
        ...includeArgs,
        ...this.getBuildArgs(doc.fileName),
        doc.fileName,
        ...this.getRunArgs(doc.fileName),
      ]),
    );

    if (this.shouldTerminalFocusOnStart(doc.uri)) {
      vscode.commands.executeCommand('workbench.action.terminal.focus');

      // Sometimes VSCode will focus on the terminal as a side-effect of `terminal.show()`,
      // in which case we need to indicate it to switch back the focus to the previous
      // focus group.
    } else {
      vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
    }
  }

  private getIncludeDirArgs(uri?: vscode.Uri): string[] {
    const workspaceFolder = uri
      ? vscode.workspace.getWorkspaceFolder(uri)
      : vscode.workspace.workspaceFolders?.[0];
    const includeDirs = config.get<string[]>(
      'lsp.includeDirs',
      workspaceFolder,
      [],
    );
    const args: string[] = [];
    for (const dir of includeDirs) {
      args.push('-I', substituteVariables(dir, workspaceFolder));
    }
    return args;
  }

  /**
   * Build the current Mojo file into a binary in the integrated terminal.
   */
  async buildFileInTerminal(file: Optional<vscode.Uri>) {
    const doc = await this.getDocumentToExecute(file);
    if (!doc) {
      return;
    }

    const sdk = await this.envManager.getActiveSDK();
    if (!sdk) {
      vscode.window.showErrorMessage(
        'No Mojo SDK detected. Configure `mojo.sdk.path` or install Mojo first.',
      );
      return;
    }

    const terminal = this.getTerminalForFile(doc, sdk);
    terminal.show();
    terminal.sendText(
      quote([
        sdk.mojoPath,
        'build',
        ...this.getIncludeDirArgs(doc.uri),
        ...this.getBuildArgs(doc.fileName),
        doc.fileName,
      ]),
    );
  }

  /**
   * Precompile a Mojo package directory into a `.mojoc` artifact.
   */
  async precompilePackage(target: Optional<vscode.Uri>) {
    const sdk = await this.envManager.getActiveSDK();
    if (!sdk) {
      vscode.window.showErrorMessage(
        'No Mojo SDK detected. Configure `mojo.sdk.path` or install Mojo first.',
      );
      return;
    }

    const defaultSource =
      target?.fsPath ??
      (vscode.window.activeTextEditor
        ? path.dirname(vscode.window.activeTextEditor.document.fileName)
        : (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '.'));

    const sourceDir = await vscode.window.showInputBox({
      title: 'Mojo: Precompile Package — Source Directory',
      prompt: 'Enter the package directory containing __init__.mojo',
      value: defaultSource,
    });
    if (!sourceDir) {
      return;
    }

    const defaultOutput = path.join(
      path.dirname(sourceDir),
      `${path.basename(sourceDir)}.mojoc`,
    );
    const outputFile = await vscode.window.showInputBox({
      title: 'Mojo: Precompile Package — Output File',
      prompt: 'Enter the output .mojoc (or .mojopkg) file path',
      value: defaultOutput,
    });
    if (!outputFile) {
      return;
    }

    const terminal = this.getNamedTerminal('Mojo: Precompile', sdk);
    terminal.show();
    terminal.sendText(
      quote([
        sdk.mojoPath,
        'precompile',
        ...this.getIncludeDirArgs(vscode.Uri.file(sourceDir)),
        sourceDir,
        '-o',
        outputFile,
      ]),
    );
  }

  /**
   * Generate JSON documentation from docstrings using `mojo doc`.
   */
  async generateDocsInTerminal(file: Optional<vscode.Uri>) {
    const doc = await this.getDocumentToExecute(file);
    if (!doc) {
      return;
    }

    const sdk = await this.envManager.getActiveSDK();
    if (!sdk) {
      vscode.window.showErrorMessage(
        'No Mojo SDK detected. Configure `mojo.sdk.path` or install Mojo first.',
      );
      return;
    }

    const terminal = this.getNamedTerminal('Mojo: Docs', sdk);
    terminal.show();
    terminal.sendText(
      quote([
        sdk.mojoPath,
        'doc',
        ...this.getIncludeDirArgs(doc.uri),
        doc.fileName,
      ]),
    );
  }

  /**
   * Launch an interactive Mojo REPL in an integrated terminal.
   */
  async openRepl() {
    const sdk = await this.envManager.getActiveSDK();
    if (!sdk) {
      vscode.window.showErrorMessage(
        'No Mojo SDK detected. Configure `mojo.sdk.path` or install Mojo first.',
      );
      return;
    }

    const terminal = this.getNamedTerminal('Mojo: REPL', sdk);
    terminal.show();
    terminal.sendText(quote([sdk.mojoPath, 'repl']));
  }

  /**
   * Clear the Mojo compile cache (`mojo --clear-cache -f`).
   */
  async clearCompileCache(): Promise<boolean> {
    const sdk = await this.envManager.getActiveSDK();
    if (!sdk) {
      vscode.window.showErrorMessage(
        'No Mojo SDK detected. Configure `mojo.sdk.path` or install Mojo first.',
      );
      return false;
    }

    const confirm = await vscode.window.showWarningMessage(
      'Clear the Mojo compile cache (.mojo_cache)?',
      { modal: true },
      'Clear Cache',
    );
    if (confirm !== 'Clear Cache') {
      return false;
    }

    try {
      const { stdout, stderr } = await execFileAsync(
        sdk.mojoPath,
        ['--clear-cache', '-f'],
        { env: { ...process.env, ...sdk.getProcessEnv() } },
      );
      const details = (
        stdout ||
        stderr ||
        'Mojo compile cache cleared.'
      ).trim();
      vscode.window.showInformationMessage(details);
      return true;
    } catch (err: unknown) {
      const message =
        (err as { stderr?: string }).stderr ||
        (err instanceof Error ? err.message : String(err));
      vscode.window.showErrorMessage(
        `Failed to clear Mojo compile cache: ${message}`,
      );
      return false;
    }
  }

  private getNamedTerminal(name: string, sdk: SDK): vscode.Terminal {
    const existing = vscode.window.terminals.find((t) => t.name === name);
    if (existing) {
      return existing;
    }
    return vscode.window.createTerminal({
      name,
      env: sdk.getProcessEnv(),
    });
  }

  /**
   * Debug the current file.
   *
   * @param runInTerminal If true, then a target is launched in a new
   *     terminal, and therefore its stdin and stdout are not managed by the
   *     Debug Console.
   */
  async debugFile(file: Optional<vscode.Uri>, runInTerminal: boolean) {
    const doc = await this.getDocumentToExecute(file);

    if (!doc) {
      return;
    }

    const debugConfig: MojoDebugConfiguration = {
      type: 'mojo-lldb',
      name: 'Mojo',
      request: 'launch',
      mojoFile: doc.fileName,
      runInTerminal: runInTerminal,
      buildArgs: this.getBuildArgs(doc.fileName),
      args: this.getRunArgs(doc.fileName),
    };
    await vscode.debug.startDebugging(
      vscode.workspace.getWorkspaceFolder(doc.uri),
      debugConfig as vscode.DebugConfiguration,
    );
  }

  /**
   * Get a terminal to use for the given file.
   */
  getTerminalForFile(doc: vscode.TextDocument, sdk: SDK): vscode.Terminal {
    const fullId = `${doc.fileName} · ${sdk.mojoPath}`;
    // We have to keep the full terminal name short so that VS Code renders it nicely,
    // and we have to keep it unique among other files.
    const terminalName = `Mojo: ${path.basename(doc.fileName)} · ${md5(fullId).substring(0, 5)}`;

    // Look for an existing terminal.
    const terminal = vscode.window.terminals.find(
      (t) => t.name === terminalName,
    );

    if (terminal) {
      return terminal;
    }

    // Build a new terminal.
    return vscode.window.createTerminal({
      name: terminalName,
      env: sdk.getProcessEnv(),
      hideFromUser: true,
    });
  }

  /**
   * Get the vscode.Document to execute, ensuring that it's saved if pending
   * changes exist.
   *
   * This method show a pop up in case of errors.
   *
   * @param file If provided, the document will point to this file, otherwise,
   *     it will point to the currently active document.
   */
  async getDocumentToExecute(
    file?: vscode.Uri,
  ): Promise<Optional<vscode.TextDocument>> {
    const doc =
      file === undefined
        ? vscode.window.activeTextEditor?.document
        : await vscode.workspace.openTextDocument(file);
    if (!doc) {
      vscode.window.showErrorMessage(
        `Couldn't access the file '${file}' for execution.`,
      );
      return undefined;
    }
    if (doc.isDirty && !(await doc.save())) {
      vscode.window.showErrorMessage(
        `Couldn't save file '${file}' before execution.`,
      );
      return undefined;
    }
    return doc;
  }

  /**
   * Returns true if the terminal should be focused on start.
   */
  private shouldTerminalFocusOnStart(uri: vscode.Uri): boolean {
    return config.get<boolean>(
      'run.focusOnTerminalAfterLaunch',
      vscode.workspace.getWorkspaceFolder(uri),
      false,
    );
  }
}

/**
 * Activate the run commands, used for executing and debugging mojo files.
 *
 * @returns A disposable connected to the lifetime of the registered run
 *     commands.
 */
export function activateRunCommands(
  envManager: PythonEnvironmentManager,
  context: vscode.ExtensionContext,
): vscode.Disposable {
  return new ExecutionManager(envManager, context);
}
