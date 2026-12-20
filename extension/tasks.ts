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

import * as vscode from 'vscode';
import * as config from './utils/config';
import { substituteVariables } from './utils/vscodeVariables';
import { PythonEnvironmentManager, SDK } from './pyenv';
import { Optional } from './types';

export type MojoTaskCommand = 'run' | 'build' | 'precompile' | 'format' | 'doc';

export interface MojoTaskDefinition extends vscode.TaskDefinition {
  type: 'mojo';
  command: MojoTaskCommand;
  file?: string;
  args?: string[];
  cwd?: string;
}

function buildMojoTaskArgs(
  definition: MojoTaskDefinition,
  workspaceFolder: Optional<vscode.WorkspaceFolder>,
): string[] {
  const args: string[] = [definition.command];

  if (
    definition.command === 'run' ||
    definition.command === 'build' ||
    definition.command === 'precompile' ||
    definition.command === 'doc'
  ) {
    const includeDirs = config.get<string[]>(
      'lsp.includeDirs',
      workspaceFolder,
      [],
    );
    for (const dir of includeDirs) {
      args.push('-I', substituteVariables(dir, workspaceFolder));
    }
  }

  if (definition.args && definition.args.length > 0) {
    args.push(...definition.args);
  }

  if (definition.file) {
    args.push(definition.file);
  }

  return args;
}

function createMojoTask(
  definition: MojoTaskDefinition,
  label: string,
  sdk: SDK,
  scope: vscode.WorkspaceFolder | vscode.TaskScope,
  group?: vscode.TaskGroup,
): vscode.Task {
  const workspaceFolder =
    typeof scope === 'object' ? scope : vscode.workspace.workspaceFolders?.[0];
  const args = buildMojoTaskArgs(definition, workspaceFolder);
  const cwd = definition.cwd ?? workspaceFolder?.uri.fsPath;
  const execution = new vscode.ProcessExecution(sdk.mojoPath, args, {
    cwd,
    env: {
      ...(process.env as Record<string, string>),
      ...Object.fromEntries(
        Object.entries(sdk.getProcessEnv()).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
    },
  });

  const task = new vscode.Task(
    definition,
    scope,
    label,
    'mojo',
    execution,
    '$mojo',
  );
  if (group) {
    task.group = group;
  }
  return task;
}

export class MojoTaskProvider implements vscode.TaskProvider {
  public static readonly TaskType = 'mojo';

  constructor(private readonly envManager: PythonEnvironmentManager) {}

  async provideTasks(): Promise<vscode.Task[]> {
    const sdk = await this.envManager.getActiveSDK();
    if (!sdk) {
      return [];
    }

    const scope =
      vscode.workspace.workspaceFolders?.[0] ?? vscode.TaskScope.Workspace;
    const tasks: vscode.Task[] = [
      createMojoTask(
        {
          type: 'mojo',
          command: 'run',
          file: '${file}',
        },
        'Run current file',
        sdk,
        scope,
      ),
      createMojoTask(
        {
          type: 'mojo',
          command: 'build',
          file: '${file}',
        },
        'Build current file',
        sdk,
        scope,
        vscode.TaskGroup.Build,
      ),
      createMojoTask(
        {
          type: 'mojo',
          command: 'build',
          args: ['--no-optimization', '--debug-level', 'full'],
          file: '${file}',
        },
        'Build current file (debug)',
        sdk,
        scope,
        vscode.TaskGroup.Build,
      ),
      createMojoTask(
        {
          type: 'mojo',
          command: 'format',
          file: '.',
        },
        'Format workspace',
        sdk,
        scope,
      ),
      createMojoTask(
        {
          type: 'mojo',
          command: 'precompile',
          file: '.',
        },
        'Precompile package',
        sdk,
        scope,
        vscode.TaskGroup.Build,
      ),
      createMojoTask(
        {
          type: 'mojo',
          command: 'doc',
          file: '${file}',
        },
        'Generate docs for current file',
        sdk,
        scope,
      ),
    ];

    return tasks;
  }

  async resolveTask(task: vscode.Task): Promise<vscode.Task | undefined> {
    const definition = task.definition as Partial<MojoTaskDefinition>;
    if (definition.type !== MojoTaskProvider.TaskType || !definition.command) {
      return undefined;
    }

    const sdk = await this.envManager.getActiveSDK();
    if (!sdk) {
      return undefined;
    }

    const fullDef: MojoTaskDefinition = {
      type: 'mojo',
      command: definition.command,
      file: definition.file,
      args: definition.args,
      cwd: definition.cwd,
    };

    return createMojoTask(
      fullDef,
      task.name || `mojo ${fullDef.command}`,
      sdk,
      task.scope ?? vscode.TaskScope.Workspace,
      task.group,
    );
  }
}

export function registerMojoTaskProvider(
  envManager: PythonEnvironmentManager,
): vscode.Disposable {
  return vscode.tasks.registerTaskProvider(
    MojoTaskProvider.TaskType,
    new MojoTaskProvider(envManager),
  );
}
