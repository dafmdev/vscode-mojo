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
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import * as vscode from 'vscode';

import { get } from './utils/config';
import { PythonEnvironmentManager, SDK } from './pyenv';
import { Logger } from './logging';

const execFileAsync = promisify(execFile);

export type FormattingProviderMode = 'auto' | 'mojo-format' | 'mblack';

function hasLineLengthArg(args: string[]): boolean {
  return args.some(
    (arg) =>
      arg === '-l' ||
      arg === '--line-length' ||
      arg.startsWith('--line-length='),
  );
}

function fullDocumentRange(document: vscode.TextDocument): vscode.Range {
  return new vscode.Range(
    document.lineAt(0).range.start,
    document.lineAt(document.lineCount - 1).rangeIncludingLineBreak.end,
  );
}

async function formatWithMblack(
  mblackPath: string,
  sdk: SDK,
  document: vscode.TextDocument,
  args: string[],
  cwd: string | undefined,
  logger: Logger,
): Promise<vscode.TextEdit[]> {
  return new Promise<vscode.TextEdit[]>(function (resolve, reject) {
    const originalDocumentText = document.getText();
    const child = execFile(
      mblackPath,
      ['--fast', '--preview', '--quiet', '-t', 'mojo', ...args, '-'],
      { cwd, env: { ...process.env, ...sdk.getProcessEnv() } },
      (error, stdout, stderr) => {
        if (error) {
          logger.error(`Formatting error (mblack):\n${stderr}`);
          reject(error);
          return;
        }

        if (originalDocumentText.length > 0 && stdout.length === 0) {
          resolve([]);
          return;
        }

        if (stdout === originalDocumentText) {
          resolve([]);
          return;
        }

        resolve([new vscode.TextEdit(fullDocumentRange(document), stdout)]);
      },
    );

    child.stdin?.write(originalDocumentText);
    child.stdin?.end();
  });
}

async function formatWithMojoFormat(
  sdk: SDK,
  document: vscode.TextDocument,
  args: string[],
  cwd: string | undefined,
  logger: Logger,
): Promise<vscode.TextEdit[]> {
  const originalDocumentText = document.getText();
  const tmpDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'mojo-format-'),
  );
  const ext = document.fileName.endsWith('.🔥') ? '.🔥' : '.mojo';
  const tmpFile = path.join(tmpDir, `buffer${ext}`);
  try {
    await fs.promises.writeFile(tmpFile, originalDocumentText, 'utf8');
    await execFileAsync(sdk.mojoPath, ['format', '--quiet', ...args, tmpFile], {
      cwd,
      env: { ...process.env, ...sdk.getProcessEnv() },
    });
    const formatted = await fs.promises.readFile(tmpFile, 'utf8');
    if (originalDocumentText.length > 0 && formatted.length === 0) {
      return [];
    }
    if (formatted === originalDocumentText) {
      return [];
    }
    return [new vscode.TextEdit(fullDocumentRange(document), formatted)];
  } catch (err: unknown) {
    const stderr =
      (err as { stderr?: string }).stderr ||
      (err instanceof Error ? err.message : String(err));
    logger.error(`Formatting error (mojo format):\n${stderr}`);
    throw err;
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {
      // Ignore cleanup errors.
    });
  }
}

export function registerFormatter(
  envManager: PythonEnvironmentManager,
  logger: Logger,
) {
  return vscode.languages.registerDocumentFormattingEditProvider('mojo', {
    async provideDocumentFormattingEdits(document, _options) {
      const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
      const backupFolder = vscode.workspace.workspaceFolders?.[0];
      const cwd = workspaceFolder?.uri?.fsPath || backupFolder?.uri.fsPath;
      const configuredArgs = [
        ...get<string[]>('formatting.args', workspaceFolder, []),
      ];
      const lineLength = get<number | null>(
        'formatting.lineLength',
        workspaceFolder,
        null,
      );
      if (
        typeof lineLength === 'number' &&
        lineLength > 0 &&
        !hasLineLengthArg(configuredArgs)
      ) {
        configuredArgs.push('--line-length', String(lineLength));
      }

      const provider = get<FormattingProviderMode>(
        'formatting.provider',
        workspaceFolder,
        'auto',
      );

      const sdk = await envManager.getActiveSDK();
      if (!sdk) {
        return [];
      }

      const useMblack =
        provider === 'mblack' || (provider === 'auto' && !!sdk.mblackPath);

      if (useMblack && sdk.mblackPath) {
        return formatWithMblack(
          sdk.mblackPath,
          sdk,
          document,
          configuredArgs,
          cwd,
          logger,
        );
      }

      return formatWithMojoFormat(sdk, document, configuredArgs, cwd, logger);
    },
  });
}
