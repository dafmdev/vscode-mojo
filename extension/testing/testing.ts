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
import * as path from 'path';
import * as vscode from 'vscode';
import * as config from '../utils/config';
import { substituteVariables } from '../utils/vscodeVariables';
import { DisposableContext } from '../utils/disposableContext';
import { Logger } from '../logging';
import { PythonEnvironmentManager, SDK } from '../pyenv';
import { MojoDebugConfiguration } from '../debug/debug';
import { isMojoFile, readFile } from '../utils/files';
import {
  discoverMojoTestsInText,
  parseTestSuiteOutput,
  usesTestSuite,
} from './parser';

const TEST_ID_SEP = '::';

/**
 * Class used to register and manage Mojo 1.2/1.3 `std.testing.TestSuite`
 * integration in the VS Code Testing Explorer.
 */
export class MojoTestManager extends DisposableContext {
  private envManager: PythonEnvironmentManager;
  private controller: vscode.TestController;
  private logger: Logger;
  private unitTestTag = new vscode.TestTag('unitTest');

  constructor(envManager: PythonEnvironmentManager, logger: Logger) {
    super();
    this.envManager = envManager;
    this.logger = logger;

    this.controller = vscode.tests.createTestController(
      'mojoTests',
      'Mojo Tests',
    );
    this.pushSubscription(this.controller);

    this.controller.resolveHandler = async (item) => {
      if (!item) {
        await this.discoverWorkspaceTests();
      } else if (item.uri) {
        await this.discoverTestsInUri(item.uri);
      }
    };

    this.controller.createRunProfile(
      'Run',
      vscode.TestRunProfileKind.Run,
      (request, token) =>
        this.runHandler(/*shouldDebug=*/ false, request, token),
      /*isDefault=*/ true,
    );

    this.controller.createRunProfile(
      'Debug',
      vscode.TestRunProfileKind.Debug,
      (request, token) =>
        this.runHandler(/*shouldDebug=*/ true, request, token),
    );
  }

  /**
   * Activate the Mojo test explorer watchers and commands.
   */
  async activate() {
    this.pushSubscription(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        this.discoverTestsInDocument(doc);
      }),
    );
    this.pushSubscription(
      vscode.workspace.onDidChangeTextDocument((event) => {
        this.discoverTestsInDocument(event.document);
      }),
    );
    this.pushSubscription(
      vscode.workspace.onDidSaveTextDocument((doc) => {
        this.discoverTestsInDocument(doc);
      }),
    );

    const watcher = vscode.workspace.createFileSystemWatcher(
      '**/*test*.{mojo,🔥}',
    );
    this.pushSubscription(watcher);
    this.pushSubscription(
      watcher.onDidCreate((uri) => this.discoverTestsInUri(uri)),
    );
    this.pushSubscription(
      watcher.onDidChange((uri) => this.discoverTestsInUri(uri)),
    );
    this.pushSubscription(
      watcher.onDidDelete((uri) => {
        this.controller.items.delete(uri.fsPath);
      }),
    );

    const normalizeUri = (uri?: vscode.Uri | string): vscode.Uri | undefined =>
      typeof uri === 'string' ? vscode.Uri.parse(uri) : uri;

    this.pushSubscription(
      vscode.commands.registerCommand(
        'mojo.test.runSingle',
        async (uri?: vscode.Uri | string, testName?: string) => {
          const targetUri =
            normalizeUri(uri) ?? vscode.window.activeTextEditor?.document.uri;
          if (!targetUri) {
            return;
          }
          await this.discoverTestsInUri(targetUri);
          const fileItem = this.controller.items.get(targetUri.fsPath);
          const targetItem = testName
            ? fileItem?.children.get(
                `${targetUri.fsPath}${TEST_ID_SEP}${testName}`,
              )
            : fileItem;
          if (!targetItem) {
            return;
          }
          const request = new vscode.TestRunRequest([targetItem]);
          const cts = new vscode.CancellationTokenSource();
          try {
            await this.runHandler(/*shouldDebug=*/ false, request, cts.token);
          } finally {
            cts.dispose();
          }
        },
      ),
    );

    this.pushSubscription(
      vscode.commands.registerCommand(
        'mojo.test.debugSingle',
        async (uri?: vscode.Uri | string, testName?: string) => {
          const targetUri =
            normalizeUri(uri) ?? vscode.window.activeTextEditor?.document.uri;
          if (!targetUri) {
            return;
          }
          await this.debugTestFile(targetUri, testName ? [testName] : []);
        },
      ),
    );

    for (const textDoc of vscode.workspace.textDocuments) {
      this.discoverTestsInDocument(textDoc);
    }
  }

  private async discoverWorkspaceTests() {
    const excludePattern =
      '**/{.pixi,.venv,venv,node_modules,.git,.derived}/**';
    const files = await vscode.workspace.findFiles(
      '**/*test*.{mojo,🔥}',
      excludePattern,
    );
    for (const uri of files) {
      await this.discoverTestsInUri(uri);
    }
  }

  private async discoverTestsInUri(uri: vscode.Uri) {
    if (!isMojoFile(uri)) {
      return;
    }
    const openDoc = vscode.workspace.textDocuments.find(
      (doc) => doc.uri.toString() === uri.toString(),
    );
    if (openDoc) {
      this.discoverTestsInDocument(openDoc);
      return;
    }
    const text = await readFile(uri.fsPath);
    if (text === undefined) {
      this.controller.items.delete(uri.fsPath);
      return;
    }
    this.updateItemsForFile(uri, text);
  }

  public discoverTestsInDocument(document: vscode.TextDocument) {
    if (document.languageId !== 'mojo') {
      return;
    }
    this.updateItemsForFile(document.uri, document.getText());
  }

  private updateItemsForFile(uri: vscode.Uri, text: string) {
    const fileName = path.basename(uri.fsPath);
    const isTestFileName = /(?:^test_.*|_test)\.(?:mojo|🔥)$/.test(fileName);
    if (!usesTestSuite(text) && !isTestFileName) {
      this.controller.items.delete(uri.fsPath);
      return;
    }

    const discovered = discoverMojoTestsInText(text);
    if (discovered.length === 0) {
      this.controller.items.delete(uri.fsPath);
      return;
    }

    let fileItem = this.controller.items.get(uri.fsPath);
    if (!fileItem) {
      fileItem = this.controller.createTestItem(uri.fsPath, fileName, uri);
      fileItem.canResolveChildren = false;
      this.controller.items.add(fileItem);
    }

    const children: vscode.TestItem[] = discovered.map((test) => {
      const id = `${uri.fsPath}${TEST_ID_SEP}${test.name}`;
      const item = this.controller.createTestItem(id, test.name, uri);
      item.range = new vscode.Range(
        new vscode.Position(test.line, test.startChar),
        new vscode.Position(test.line, test.endChar),
      );
      item.tags = [this.unitTestTag];
      return item;
    });

    fileItem.children.replace(children);
  }

  async runHandler(
    shouldDebug: boolean,
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
  ) {
    // Group requested tests by file path.
    const testsByFile = new Map<
      string,
      { fileItem: vscode.TestItem; tests: vscode.TestItem[]; runAll: boolean }
    >();

    const excluded = new Set(request.exclude ?? []);
    const roots: vscode.TestItem[] = [];
    if (request.include) {
      request.include.forEach((item) => roots.push(item));
    } else {
      this.controller.items.forEach((item) => roots.push(item));
    }

    for (const item of roots) {
      if (excluded.has(item)) {
        continue;
      }
      if (item.tags.includes(this.unitTestTag) && item.parent) {
        const fileItem = item.parent;
        let entry = testsByFile.get(fileItem.id);
        if (!entry) {
          entry = { fileItem, tests: [], runAll: false };
          testsByFile.set(fileItem.id, entry);
        }
        entry.tests.push(item);
      } else {
        const childTests: vscode.TestItem[] = [];
        item.children.forEach((child) => {
          if (!excluded.has(child)) {
            childTests.push(child);
          }
        });
        if (childTests.length > 0) {
          testsByFile.set(item.id, {
            fileItem: item,
            tests: childTests,
            runAll: excluded.size === 0,
          });
        }
      }
    }

    if (shouldDebug) {
      for (const entry of testsByFile.values()) {
        if (token.isCancellationRequested || !entry.fileItem.uri) {
          break;
        }
        const onlyNames = entry.runAll ? [] : entry.tests.map((t) => t.label);
        await this.debugTestFile(entry.fileItem.uri, onlyNames);
      }
      return;
    }

    const run = this.controller.createTestRun(request);
    try {
      const sdk = await this.envManager.getActiveSDK();
      if (!sdk) {
        for (const entry of testsByFile.values()) {
          for (const test of entry.tests) {
            run.errored(
              test,
              new vscode.TestMessage(
                'No Mojo SDK found. Configure `mojo.sdk.path` or install Mojo.',
              ),
            );
          }
        }
        return;
      }

      for (const entry of testsByFile.values()) {
        if (token.isCancellationRequested) {
          break;
        }
        await this.executeFileTests(run, sdk, entry, token);
      }
    } finally {
      run.end();
    }
  }

  private async debugTestFile(uri: vscode.Uri, onlyTestNames: string[]) {
    const doc = vscode.workspace.textDocuments.find(
      (d) => d.uri.toString() === uri.toString(),
    );
    if (doc?.isDirty) {
      await doc.save();
    }

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    const includeDirs = config.get<string[]>(
      'lsp.includeDirs',
      workspaceFolder,
      [],
    );
    const buildArgs: string[] = [];
    for (const dir of includeDirs) {
      buildArgs.push('-I', substituteVariables(dir, workspaceFolder));
    }

    const args = onlyTestNames.length > 0 ? ['--only', ...onlyTestNames] : [];

    const debugConfig: MojoDebugConfiguration = {
      type: 'mojo-lldb',
      name:
        onlyTestNames.length === 1
          ? `Mojo Test: ${onlyTestNames[0]}`
          : `Mojo Tests: ${path.basename(uri.fsPath)}`,
      request: 'launch',
      mojoFile: uri.fsPath,
      buildArgs,
      args,
      cwd: workspaceFolder?.uri.fsPath ?? path.dirname(uri.fsPath),
      runInTerminal: false,
    };

    await vscode.debug.startDebugging(
      workspaceFolder,
      debugConfig as vscode.DebugConfiguration,
    );
  }

  private async executeFileTests(
    run: vscode.TestRun,
    sdk: SDK,
    entry: {
      fileItem: vscode.TestItem;
      tests: vscode.TestItem[];
      runAll: boolean;
    },
    token: vscode.CancellationToken,
  ) {
    const uri = entry.fileItem.uri!;
    const openDoc = vscode.workspace.textDocuments.find(
      (d) => d.uri.toString() === uri.toString(),
    );
    if (openDoc?.isDirty) {
      await openDoc.save();
    }

    for (const test of entry.tests) {
      run.enqueued(test);
      run.started(test);
    }

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    const includeDirs = config.get<string[]>(
      'lsp.includeDirs',
      workspaceFolder,
      [],
    );
    const cliArgs: string[] = ['run'];
    for (const dir of includeDirs) {
      cliArgs.push('-I', substituteVariables(dir, workspaceFolder));
    }
    cliArgs.push(uri.fsPath);
    if (!entry.runAll && entry.tests.length > 0) {
      cliArgs.push('--only', ...entry.tests.map((t) => t.label));
    }

    const cwd = workspaceFolder?.uri.fsPath ?? path.dirname(uri.fsPath);
    const { exitCode, combinedOutput } = await this.execMojoTestFile(
      sdk,
      cliArgs,
      cwd,
      token,
    );

    if (token.isCancellationRequested) {
      for (const test of entry.tests) {
        run.skipped(test);
      }
      return;
    }

    if (combinedOutput.length > 0) {
      run.appendOutput(combinedOutput.replace(/\r?\n/g, '\r\n'));
    }

    const parsed = parseTestSuiteOutput(combinedOutput);
    for (const test of entry.tests) {
      const result = parsed.get(test.label);
      if (!result) {
        if (exitCode !== 0) {
          run.errored(
            test,
            new vscode.TestMessage(
              combinedOutput.trim() ||
                `mojo run exited with code ${exitCode} before running ${test.label}`,
            ),
          );
        } else {
          run.skipped(test);
        }
        continue;
      }

      if (result.status === 'passed') {
        run.passed(test, result.durationMs);
      } else if (result.status === 'skipped') {
        run.skipped(test);
      } else {
        const msg = new vscode.TestMessage(
          result.message || `Test '${test.label}' failed.`,
        );
        if (result.location) {
          msg.location = new vscode.Location(
            vscode.Uri.file(result.location.filePath),
            new vscode.Position(result.location.line, result.location.column),
          );
        }
        run.failed(test, msg, result.durationMs);
      }
    }
  }

  private execMojoTestFile(
    sdk: SDK,
    args: string[],
    cwd: string,
    token: vscode.CancellationToken,
  ): Promise<{ exitCode: number; combinedOutput: string }> {
    return new Promise((resolve) => {
      const child = execFile(
        sdk.mojoPath,
        args,
        {
          cwd,
          env: { ...process.env, ...sdk.getProcessEnv() },
          maxBuffer: 10 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const exitCode = error
            ? typeof error.code === 'number'
              ? error.code
              : 1
            : 0;
          const combinedOutput = [stdout, stderr].filter(Boolean).join('\n');
          this.logger.debug(
            `Test run '${args.join(' ')}' exited with ${exitCode}`,
          );
          resolve({ exitCode, combinedOutput });
        },
      );

      const cancelSub = token.onCancellationRequested(() => {
        child.kill();
        cancelSub.dispose();
      });
      child.on('exit', () => cancelSub.dispose());
    });
  }
}
