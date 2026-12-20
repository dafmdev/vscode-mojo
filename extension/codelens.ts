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
import * as config from './utils/config';
import { MojoLSPManager } from './lsp/lsp';
import {
  discoverMainFunctionInText,
  discoverMojoTestsInText,
  usesTestSuite,
} from './testing/parser';

export class MojoCodeLensProvider implements vscode.CodeLensProvider {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this.changeEmitter.event;
  private clientStateDisposable?: vscode.Disposable;
  private lspSubscription?: { unsubscribe(): void };

  constructor(
    private readonly getLspManager?: () => MojoLSPManager | undefined,
  ) {}

  public bindLspManager() {
    const manager = this.getLspManager?.();
    if (!manager || this.lspSubscription) {
      return;
    }
    this.lspSubscription = manager.lspClientChanges.subscribe((client) => {
      this.clientStateDisposable?.dispose();
      this.clientStateDisposable = undefined;
      if (client) {
        this.clientStateDisposable = client.onDidChangeState(() => {
          this.refresh();
        });
      }
      this.refresh();
    });
  }

  private hasServerCodeLens(): boolean {
    const client = this.getLspManager?.()?.lspClient;
    return (
      client?.state === vscodelc.State.Running &&
      client.initializeResult?.capabilities?.codeLensProvider !== undefined
    );
  }

  public refresh() {
    this.changeEmitter.fire();
  }

  public dispose() {
    this.clientStateDisposable?.dispose();
    this.lspSubscription?.unsubscribe();
    this.changeEmitter.dispose();
  }

  public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    this.bindLspManager();
    if (this.hasServerCodeLens()) {
      return [];
    }
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!config.get<boolean>('codeLens.enabled', workspaceFolder, true)) {
      return [];
    }

    const text = document.getText();
    const lenses: vscode.CodeLens[] = [];

    const mainFn = discoverMainFunctionInText(text);
    if (mainFn) {
      const range = new vscode.Range(
        new vscode.Position(mainFn.line, mainFn.startChar),
        new vscode.Position(mainFn.line, mainFn.endChar),
      );
      lenses.push(
        new vscode.CodeLens(range, {
          title: '$(play) Run',
          tooltip: 'Run this Mojo file',
          command: 'mojo.file.run',
          arguments: [document.uri],
        }),
        new vscode.CodeLens(range, {
          title: '$(debug-alt) Debug',
          tooltip: 'Debug this Mojo file',
          command: 'mojo.file.debug',
          arguments: [document.uri],
        }),
      );
    }

    const fileName = path.basename(document.uri.fsPath);
    const isTestFile =
      usesTestSuite(text) || /(?:^test_.*|_test)\.(?:mojo|🔥)$/.test(fileName);
    if (isTestFile) {
      const tests = discoverMojoTestsInText(text);
      for (const test of tests) {
        const range = new vscode.Range(
          new vscode.Position(test.line, test.startChar),
          new vscode.Position(test.line, test.endChar),
        );
        lenses.push(
          new vscode.CodeLens(range, {
            title: '$(beaker) Run Test',
            tooltip: `Run ${test.name} via Mojo TestSuite`,
            command: 'mojo.test.runSingle',
            arguments: [document.uri, test.name],
          }),
          new vscode.CodeLens(range, {
            title: '$(debug-alt) Debug Test',
            tooltip: `Debug ${test.name} with Mojo LLDB`,
            command: 'mojo.test.debugSingle',
            arguments: [document.uri, test.name],
          }),
        );
      }
    }

    return lenses;
  }
}

export function registerMojoCodeLens(
  getLspManager?: () => MojoLSPManager | undefined,
): vscode.Disposable {
  const provider = new MojoCodeLensProvider(getLspManager);
  const registration = vscode.languages.registerCodeLensProvider(
    { language: 'mojo' },
    provider,
  );
  const configSub = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('mojo.codeLens.enabled')) {
      provider.refresh();
    }
  });
  return vscode.Disposable.from(registration, configSub, provider);
}
