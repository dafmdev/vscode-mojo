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
import * as vscodelc from 'vscode-languageclient/node';
import * as config from './utils/config';
import { MojoLSPManager } from './lsp/lsp';
import {
  extractPostfixTarget,
  isDecoratorPosition,
  isDunderDefPosition,
  isInCommentOrPlainString,
  isParameterConventionPosition,
} from './completionLogic';

interface DecoratorSpec {
  name: string;
  insertText?: string;
  detail: string;
  doc: string;
}

const MOJO_DECORATORS: readonly DecoratorSpec[] = [
  {
    name: 'fieldwise_init',
    detail: 'Mojo struct decorator',
    doc: 'Automatically generates a member-wise `__init__` constructor for all fields of a `struct`.',
  },
  {
    name: 'always_inline',
    detail: 'Mojo function decorator',
    doc: 'Forces the compiler to inline the function at every call site.',
  },
  {
    name: 'always_inline("nodebug")',
    insertText: 'always_inline("nodebug")',
    detail: 'Mojo function decorator',
    doc: 'Forces inlining while stripping debug info for low-level primitives.',
  },
  {
    name: 'no_inline',
    detail: 'Mojo function decorator',
    doc: 'Prevents the compiler from inlining the function.',
  },
  {
    name: 'implicit',
    detail: 'Mojo initializer decorator',
    doc: 'Allows a single-argument `__init__` constructor to be used for implicit type conversions.',
  },
  {
    name: 'explicit_destroy',
    detail: 'Mojo linear-type decorator',
    doc: 'Marks a `struct` as a linear type that must be explicitly consumed via a `deinit self` method before going out of scope.',
  },
  {
    name: 'register_passable',
    detail: 'Mojo struct decorator',
    doc: 'Indicates that a `struct` can be passed in machine registers rather than through memory.',
  },
  {
    name: 'register_passable("trivial")',
    insertText: 'register_passable("trivial")',
    detail: 'Mojo struct decorator',
    doc: 'Marks a `struct` as trivially copyable, movable, and register-passable.',
  },
  {
    name: 'staticmethod',
    detail: 'Mojo method decorator',
    doc: 'Declares a method on a type that does not receive a `self` instance.',
  },
  {
    name: 'parameter',
    detail: 'Mojo closure decorator',
    doc: 'Marks a nested closure as a compile-time parameter function.',
  },
  {
    name: 'noncapturing',
    detail: 'Mojo closure decorator',
    doc: 'Declares that a nested function does not capture variables from its enclosing scope.',
  },
  {
    name: 'export',
    insertText: 'export("${1:symbol_name}", ABI="C")',
    detail: 'Mojo FFI decorator',
    doc: 'Exports a Mojo function as an external symbol (e.g. C ABI).',
  },
  {
    name: 'deprecated',
    insertText: 'deprecated("${1:Use replacement instead}")',
    detail: 'Mojo deprecation decorator',
    doc: 'Marks a declaration as deprecated and emits a compiler warning with the provided message.',
  },
  {
    name: 'align',
    insertText: 'align(${1:16})',
    detail: 'Mojo struct alignment decorator',
    doc: 'Specifies minimum byte alignment for a `struct`.',
  },
  {
    name: 'doc_private',
    detail: 'Mojo documentation decorator',
    doc: 'Excludes a declaration from generated `mojo doc` documentation.',
  },
];

interface DunderSpec {
  label: string;
  insertText: string;
  detail: string;
  doc: string;
}

const MOJO_DUNDERS: readonly DunderSpec[] = [
  {
    label: '__init__',
    insertText: '__init__(out self${1:, }):\n    ${0:pass}',
    detail: 'def __init__(out self, ...)',
    doc: 'Initializes a newly created instance.',
  },
  {
    label: '__copyinit__',
    insertText: '__copyinit__(out self, copy: Self):\n    ${0:pass}',
    detail: 'def __copyinit__(out self, copy: Self)',
    doc: 'Copy constructor for `Copyable` types.',
  },
  {
    label: '__moveinit__',
    insertText: '__moveinit__(out self, deinit take: Self):\n    ${0:pass}',
    detail: 'def __moveinit__(out self, deinit take: Self)',
    doc: 'Move constructor for `Movable` types.',
  },
  {
    label: '__deinit__',
    insertText: '__deinit__(deinit self):\n    ${0:pass}',
    detail: 'def __deinit__(deinit self)',
    doc: 'Destructor invoked automatically when a value reaches its last use.',
  },
  {
    label: '__eq__',
    insertText: '__eq__(self, other: Self) -> Bool:\n    return ${0:False}',
    detail: 'def __eq__(self, other: Self) -> Bool',
    doc: 'Equality comparison (`==`).',
  },
  {
    label: '__ne__',
    insertText:
      '__ne__(self, other: Self) -> Bool:\n    return ${0:not (self == other)}',
    detail: 'def __ne__(self, other: Self) -> Bool',
    doc: 'Inequality comparison (`!=`).',
  },
  {
    label: '__lt__',
    insertText: '__lt__(self, other: Self) -> Bool:\n    return ${0:False}',
    detail: 'def __lt__(self, other: Self) -> Bool',
    doc: 'Less-than comparison (`<`).',
  },
  {
    label: '__str__',
    insertText: '__str__(self) -> String:\n    return ${0:String()}',
    detail: 'def __str__(self) -> String',
    doc: 'String conversion (`String(x)`).',
  },
  {
    label: '__repr__',
    insertText: '__repr__(self) -> String:\n    return ${0:String()}',
    detail: 'def __repr__(self) -> String',
    doc: 'Debug representation (`repr(x)`).',
  },
  {
    label: '__len__',
    insertText: '__len__(self) -> Int:\n    return ${0:0}',
    detail: 'def __len__(self) -> Int',
    doc: 'Container length (`len(x)`).',
  },
  {
    label: '__bool__',
    insertText: '__bool__(self) -> Bool:\n    return ${0:True}',
    detail: 'def __bool__(self) -> Bool',
    doc: 'Truthiness conversion (`Bool(x)`).',
  },
  {
    label: '__getitem__',
    insertText: '__getitem__(self, idx: ${1:Int}) -> ${2:Self}:\n    ${0:pass}',
    detail: 'def __getitem__(self, idx) -> T',
    doc: 'Indexing access (`self[idx]`).',
  },
  {
    label: '__setitem__',
    insertText:
      '__setitem__(mut self, idx: ${1:Int}, var value: ${2:Int}):\n    ${0:pass}',
    detail: 'def __setitem__(mut self, idx, var value)',
    doc: 'Indexed assignment (`self[idx] = value`).',
  },
  {
    label: '__call__',
    insertText: '__call__(self${1:}) -> ${2:None}:\n    ${0:pass}',
    detail: 'def __call__(self, ...)',
    doc: 'Makes instances callable like a function.',
  },
  {
    label: '__enter__',
    insertText: '__enter__(mut self) -> ${1:Self}:\n    ${0:pass}',
    detail: 'def __enter__(mut self)',
    doc: 'Context manager entry (`with ...:`).',
  },
  {
    label: '__exit__',
    insertText: '__exit__(mut self):\n    ${0:pass}',
    detail: 'def __exit__(mut self)',
    doc: 'Context manager exit (`with ...:`).',
  },
];

const PARAM_CONVENTIONS: readonly {
  label: string;
  detail: string;
  doc: string;
}[] = [
  {
    label: 'imm',
    detail: 'Immutable borrow convention',
    doc: 'Receives an immutable reference without copying or taking ownership (default for arguments).',
  },
  {
    label: 'mut',
    detail: 'Mutable borrow convention',
    doc: 'Receives a mutable reference; mutations are visible to the caller.',
  },
  {
    label: 'var',
    detail: 'Owned value convention',
    doc: 'Takes ownership of the argument (moved via `^` or copied).',
  },
  {
    label: 'out',
    detail: 'Uninitialized output convention',
    doc: 'Declares an uninitialized output slot (used by `__init__(out self, ...)`).',
  },
  {
    label: 'ref',
    detail: 'Parametric reference convention',
    doc: 'Receives or returns a reference with an explicit or parametric origin (`ref[origin]`).',
  },
  {
    label: 'deinit',
    detail: 'Consuming/destroying convention',
    doc: 'Takes ownership and consumes/destroys the value (used by `__deinit__(deinit self)` and linear types).',
  },
];

const MOJO_KEYWORDS: readonly {
  label: string;
  insertText?: string;
  detail: string;
  doc: string;
}[] = [
  {
    label: 'enum',
    insertText: 'enum ${1:Name}:\n    case ${2:first}\n    $0',
    detail: 'Mojo 1.3 enum declaration',
    doc: 'Declares an enumerated type with a fixed set of named cases.',
  },
  {
    label: 'union',
    insertText:
      'union ${1:Name}(Copyable):\n    case ${2:variant}(${3:Int})\n    $0',
    detail: 'Mojo 1.3 sum type / tagged union',
    doc: 'Declares a tagged union whose cases can carry distinct payloads.',
  },
  {
    label: 'guard',
    insertText: 'guard ${1:condition} else:\n    ${2:return}\n$0',
    detail: 'Mojo 1.3 early-exit guard',
    doc: 'Exits the enclosing scope early if the condition fails.',
  },
  {
    label: 'guard case',
    insertText:
      'guard case ${1:.variant}(${2:x}) = ${3:value} else:\n    ${4:return}\n$0',
    detail: 'Mojo 1.3 pattern-matching guard',
    doc: 'Unwraps a pattern into the enclosing scope or exits early in the `else` block.',
  },
  {
    label: 'match',
    insertText: 'match ${1:value}:\n    case ${2:_}:\n        $0',
    detail: 'Mojo pattern matching',
    doc: 'Matches a value against exhaustive structural/variant patterns.',
  },
  {
    label: 'comptime',
    detail: 'Compile-time declaration/evaluation',
    doc: 'Evaluates expressions, constants, aliases, or control flow at compile time.',
  },
  {
    label: 'comptime if',
    insertText: 'comptime if ${1:condition}:\n    $0',
    detail: 'Compile-time conditional',
    doc: 'Selects a branch at compile time based on a parameter condition.',
  },
  {
    label: 'comptime for',
    insertText: 'comptime for ${1:i} in range(${2:4}):\n    $0',
    detail: 'Compile-time unrolled loop',
    doc: 'Unrolls a loop at compile time.',
  },
  {
    label: 'comptime match',
    insertText: 'comptime match ${1:T}:\n    case ${2:Int}:\n        $0',
    detail: 'Compile-time pattern match',
    doc: 'Selects and compiles a matching case at compile time.',
  },
  {
    label: 'comptime assert',
    insertText: 'comptime assert ${1:condition}, "${2:message}"',
    detail: 'Compile-time assertion',
    doc: 'Verifies a boolean condition at compile time.',
  },
  {
    label: 'struct',
    detail: 'Mojo value type declaration',
    doc: 'Declares a Mojo `struct` value type.',
  },
  {
    label: 'trait',
    detail: 'Mojo interface declaration',
    doc: 'Declares a Mojo `trait` interface.',
  },
  {
    label: 'where',
    detail: 'Compile-time constraint clause',
    doc: 'Specifies parameter or trait constraints on a function, struct, or trait.',
  },
  {
    label: 'raises',
    detail: 'Error-raising function modifier',
    doc: 'Declares that a function may raise an error (untyped or `raises ErrorType`).',
  },
  {
    label: 'Self',
    detail: 'Current enclosing type',
    doc: 'Refers to the enclosing `struct`, `trait`, `enum`, or `union` type.',
  },
];

interface PostfixSpec {
  label: string;
  detail: (expr: string) => string;
  buildSnippet: (expr: string) => string;
}

const POSTFIX_TEMPLATES: readonly PostfixSpec[] = [
  {
    label: 'print',
    detail: (expr) => `print(${expr})`,
    buildSnippet: (expr) => `print(${expr})$0`,
  },
  {
    label: 'dbg',
    detail: (expr) => `print(t"${expr} = {${expr}}")`,
    buildSnippet: (expr) =>
      `print(t"${expr.replace(/"/g, '\\"')} = {${expr}}")$0`,
  },
  {
    label: 'var',
    detail: (expr) => `var name = ${expr}`,
    buildSnippet: (expr) => `var \${1:name} = ${expr}$0`,
  },
  {
    label: 'if',
    detail: (expr) => `if ${expr}:`,
    buildSnippet: (expr) => `if ${expr}:\n    $0`,
  },
  {
    label: 'not',
    detail: (expr) => `not ${expr}`,
    buildSnippet: (expr) => `not ${expr}$0`,
  },
  {
    label: 'while',
    detail: (expr) => `while ${expr}:`,
    buildSnippet: (expr) => `while ${expr}:\n    $0`,
  },
  {
    label: 'for',
    detail: (expr) => `for item in ${expr}:`,
    buildSnippet: (expr) => `for \${1:item} in ${expr}:\n    $0`,
  },
  {
    label: 'match',
    detail: (expr) => `match ${expr}:`,
    buildSnippet: (expr) => `match ${expr}:\n    case \${1:_}:\n        $0`,
  },
  {
    label: 'guard',
    detail: (expr) => `guard ${expr} else:`,
    buildSnippet: (expr) => `guard ${expr} else:\n    \${1:return}\n$0`,
  },
  {
    label: 'return',
    detail: (expr) => `return ${expr}`,
    buildSnippet: (expr) => `return ${expr}$0`,
  },
  {
    label: 'move',
    detail: (expr) => `${expr}^`,
    buildSnippet: (expr) => `${expr}^$0`,
  },
];

export class MojoCompletionProvider implements vscode.CompletionItemProvider {
  constructor(
    private readonly getLspManager?: () => MojoLSPManager | undefined,
  ) {}

  private hasEnhancedLspServer(): boolean {
    const client = this.getLspManager?.()?.lspClient;
    if (!client || client.state !== vscodelc.State.Running) {
      return false;
    }
    const triggers =
      client.initializeResult?.capabilities?.completionProvider
        ?.triggerCharacters;
    return Array.isArray(triggers) && triggers.includes('@');
  }

  private hasServerSmartCompletions(): boolean {
    const client = this.getLspManager?.()?.lspClient;
    return (
      this.hasEnhancedLspServer() &&
      client?.initializeResult?.capabilities?.completionProvider
        ?.resolveProvider === true
    );
  }

  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.CompletionItem[] | undefined {
    const linePrefix = document
      .lineAt(position.line)
      .text.slice(0, position.character);

    if (isInCommentOrPlainString(linePrefix)) {
      return undefined;
    }

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
    const contextualEnabled = config.get<boolean>(
      'completion.contextual.enable',
      workspaceFolder,
      true,
    );
    const postfixEnabled = config.get<boolean>(
      'completion.postfix.enable',
      workspaceFolder,
      true,
    );
    const enhancedLsp = this.hasEnhancedLspServer();
    const serverSmartCompletions = this.hasServerSmartCompletions();

    // 1. Decorators on `@...` (yield to LSP when enhanced mojo-lsp-server handles `@`)
    if (contextualEnabled && !enhancedLsp && isDecoratorPosition(linePrefix)) {
      const atCol = linePrefix.lastIndexOf('@');
      const replaceRange = new vscode.Range(
        position.line,
        atCol + 1,
        position.line,
        position.character,
      );
      return MOJO_DECORATORS.map((dec, idx) => {
        const item = new vscode.CompletionItem(
          dec.name,
          vscode.CompletionItemKind.Property,
        );
        item.detail = dec.detail;
        item.documentation = new vscode.MarkdownString(dec.doc);
        item.range = replaceRange;
        item.sortText = `0-dec-${String(idx).padStart(2, '0')}`;
        if (dec.insertText) {
          item.insertText = new vscode.SnippetString(dec.insertText);
        }
        return item;
      });
    }

    // 2. Postfix completions on `<expr>.<partial>` (yield when server provides
    // native postfix completions to avoid duplicate items).
    if (postfixEnabled && !serverSmartCompletions) {
      const target = extractPostfixTarget(linePrefix);
      if (target) {
        const deleteRange = new vscode.Range(
          position.line,
          target.exprStart,
          position.line,
          target.dotOffset + 1,
        );
        const replaceRange = new vscode.Range(
          position.line,
          target.dotOffset + 1,
          position.line,
          position.character,
        );
        return POSTFIX_TEMPLATES.map((tpl, idx) => {
          const item = new vscode.CompletionItem(
            tpl.label,
            vscode.CompletionItemKind.Snippet,
          );
          item.detail = `${tpl.detail(target.expr)} (postfix)`;
          item.documentation = new vscode.MarkdownString(
            `Postfix expansion:\n\`\`\`mojo\n${tpl.detail(target.expr)}\n\`\`\``,
          );
          item.filterText = tpl.label;
          item.range = replaceRange;
          item.insertText = new vscode.SnippetString(
            tpl.buildSnippet(target.expr),
          );
          item.additionalTextEdits = [vscode.TextEdit.delete(deleteRange)];
          // Rank after real LSP methods/properties (`0-...`), while matching
          // immediately when the user types `.print`, `.match`, `.var`, etc.
          item.sortText = `z-postfix-${String(idx).padStart(2, '0')}`;
          return item;
        });
      }
    }

    if (!contextualEnabled) {
      return undefined;
    }

    // 3. Dunder method definitions inside a type body (`    def __...`)
    // Yield to LSP when server provides native dunder override snippets.
    if (!serverSmartCompletions && isDunderDefPosition(linePrefix)) {
      const match = linePrefix.match(/(__?[A-Za-z_]*)$/);
      const startCol = match
        ? position.character - match[1].length
        : position.character;
      const replaceRange = new vscode.Range(
        position.line,
        startCol,
        position.line,
        position.character,
      );
      return MOJO_DUNDERS.map((d, idx) => {
        const item = new vscode.CompletionItem(
          d.label,
          vscode.CompletionItemKind.Method,
        );
        item.detail = d.detail;
        item.documentation = new vscode.MarkdownString(d.doc);
        item.range = replaceRange;
        item.insertText = new vscode.SnippetString(d.insertText);
        item.sortText = `0-dunder-${String(idx).padStart(2, '0')}`;
        return item;
      });
    }

    // 4. Function parameter conventions (`def foo(mut ...`)
    // Yield to LSP when server provides native convention completions.
    if (!serverSmartCompletions && isParameterConventionPosition(linePrefix)) {
      return PARAM_CONVENTIONS.map((conv, idx) => {
        const item = new vscode.CompletionItem(
          conv.label,
          vscode.CompletionItemKind.Keyword,
        );
        item.detail = conv.detail;
        item.documentation = new vscode.MarkdownString(conv.doc);
        item.insertText = `${conv.label} `;
        item.sortText = `1-param-${String(idx).padStart(2, '0')}`;
        return item;
      });
    }

    // Don't emit general keywords after `.` (member access or `.variant`).
    if (/\.[A-Za-z_]*$/.test(linePrefix)) {
      return undefined;
    }

    // 5. General Mojo 1.3 keyword completions (low priority so LSP symbols win;
    // when enhanced mojo-lsp-server is active, only emit multi-token / snippet
    // templates that the LSP doesn't supply so there are no duplicate plain keywords).
    const keywords = enhancedLsp
      ? MOJO_KEYWORDS.filter((kw) => kw.insertText !== undefined)
      : MOJO_KEYWORDS;
    return keywords.map((kw, idx) => {
      const item = new vscode.CompletionItem(
        kw.label,
        vscode.CompletionItemKind.Keyword,
      );
      item.detail = kw.detail;
      item.documentation = new vscode.MarkdownString(kw.doc);
      if (kw.insertText) {
        item.insertText = new vscode.SnippetString(kw.insertText);
      }
      item.sortText = `z-kw-${String(idx).padStart(2, '0')}`;
      return item;
    });
  }
}

export function registerMojoCompletionProvider(
  getLspManager?: () => MojoLSPManager | undefined,
): vscode.Disposable {
  return vscode.languages.registerCompletionItemProvider(
    [
      { language: 'mojo' },
      { scheme: 'vscode-notebook-cell', language: 'mojo' },
    ],
    new MojoCompletionProvider(getLspManager),
    '@',
    '.',
    '_',
  );
}
