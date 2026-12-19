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
import { MojoLSPManager } from './lsp/lsp';
import {
  MojoSymbolKind,
  ParsedMojoSymbol,
  parseMojoDocumentSymbols,
} from './symbolsParser';

function toVsCodeSymbolKind(kind: MojoSymbolKind): vscode.SymbolKind {
  switch (kind) {
    case 'struct':
      return vscode.SymbolKind.Struct;
    case 'class':
      return vscode.SymbolKind.Class;
    case 'trait':
      return vscode.SymbolKind.Interface;
    case 'enum':
    case 'union':
      return vscode.SymbolKind.Enum;
    case 'enumMember':
      return vscode.SymbolKind.EnumMember;
    case 'constructor':
      return vscode.SymbolKind.Constructor;
    case 'method':
      return vscode.SymbolKind.Method;
    case 'function':
      return vscode.SymbolKind.Function;
    case 'field':
      return vscode.SymbolKind.Field;
    case 'constant':
      return vscode.SymbolKind.Constant;
  }
}

function toDocumentSymbol(
  parsed: ParsedMojoSymbol,
  document: vscode.TextDocument,
): vscode.DocumentSymbol {
  const startLine = Math.min(parsed.startLine, document.lineCount - 1);
  const endLine = Math.min(parsed.endLine, document.lineCount - 1);
  const fullRange = new vscode.Range(
    new vscode.Position(startLine, 0),
    document.lineAt(endLine).range.end,
  );
  const selectionRange = new vscode.Range(
    new vscode.Position(startLine, parsed.selectionStartChar),
    new vscode.Position(startLine, parsed.selectionEndChar),
  );
  const symbol = new vscode.DocumentSymbol(
    parsed.name,
    parsed.detail,
    toVsCodeSymbolKind(parsed.kind),
    fullRange,
    selectionRange,
  );
  symbol.children = parsed.children.map((child) =>
    toDocumentSymbol(child, document),
  );
  return symbol;
}

export class MojoDocumentSymbolProvider
  implements vscode.DocumentSymbolProvider
{
  constructor(
    private readonly getLspManager: () => MojoLSPManager | undefined,
  ) {}

  provideDocumentSymbols(
    document: vscode.TextDocument,
  ): vscode.DocumentSymbol[] {
    // Automatically yield if a future mojo-lsp-server enables documentSymbolProvider.
    const lspCaps =
      this.getLspManager()?.lspClient?.initializeResult?.capabilities;
    if (lspCaps?.documentSymbolProvider) {
      return [];
    }

    const parsed = parseMojoDocumentSymbols(document.getText());
    return parsed.map((sym) => toDocumentSymbol(sym, document));
  }
}

export function registerMojoDocumentSymbolProvider(
  getLspManager: () => MojoLSPManager | undefined,
): vscode.Disposable {
  return vscode.languages.registerDocumentSymbolProvider(
    [
      { language: 'mojo' },
      { scheme: 'vscode-notebook-cell', language: 'mojo' },
    ],
    new MojoDocumentSymbolProvider(getLspManager),
  );
}
