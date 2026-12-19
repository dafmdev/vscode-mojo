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

export type MojoSymbolKind =
  | 'struct'
  | 'class'
  | 'trait'
  | 'enum'
  | 'union'
  | 'enumMember'
  | 'constructor'
  | 'method'
  | 'function'
  | 'field'
  | 'constant';

export interface ParsedMojoSymbol {
  name: string;
  detail: string;
  kind: MojoSymbolKind;
  indent: number;
  startLine: number;
  endLine: number;
  selectionStartChar: number;
  selectionEndChar: number;
  children: ParsedMojoSymbol[];
}

const TYPE_DECL_RE =
  /^(\s*)(struct|class|trait|enum|union)\s+([A-Za-z_]\w*)(.*)$/;
const FUNC_DECL_RE =
  /^(\s*)(?:(?:__)?async\s+)?(?:def|fn)\s+([A-Za-z_]\w*)(.*)$/;
const CASE_DECL_RE = /^(\s*)case\s+([A-Za-z_]\w*)(.*)$/;
const FIELD_DECL_RE = /^(\s*)var\s+([A-Za-z_]\w*)\s*:\s*([^=#\n]*)/;
const COMPTIME_DECL_RE =
  /^(\s*)comptime\s+(?!if\b|for\b|match\b|assert\b|var\b)([A-Za-z_]\w*)(.*)$/;

function leadingIndent(line: string): number {
  let count = 0;
  for (const ch of line) {
    if (ch === ' ') {
      count += 1;
    } else if (ch === '\t') {
      count += 4;
    } else {
      break;
    }
  }
  return count;
}

function isTypeContainer(kind: MojoSymbolKind): boolean {
  return (
    kind === 'struct' ||
    kind === 'class' ||
    kind === 'trait' ||
    kind === 'enum' ||
    kind === 'union'
  );
}

/**
 * Parses a Mojo source file into a hierarchical outline of symbols suitable for
 * VS Code's DocumentSymbolProvider (Outline, Breadcrumbs, Sticky Scroll, Go to Symbol).
 */
export function parseMojoDocumentSymbols(text: string): ParsedMojoSymbol[] {
  const lines = text.split(/\r?\n/);
  const roots: ParsedMojoSymbol[] = [];
  const stack: ParsedMojoSymbol[] = [];

  let inTripleDouble = false;
  let inTripleSingle = false;

  const closeDeeperOrEqual = (indent: number, currentLine: number) => {
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      const closed = stack.pop()!;
      closed.endLine = Math.max(closed.startLine, currentLine - 1);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Skip blank lines and comments (they don't close enclosing blocks).
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    // Track triple-quoted docstrings so code examples inside docstrings don't
    // pollute the document outline.
    const doubleTriple = line.match(/"""/g);
    if (!inTripleSingle && doubleTriple) {
      if (doubleTriple.length % 2 === 1) {
        inTripleDouble = !inTripleDouble;
      }
      continue;
    }
    const singleTriple = line.match(/'''/g);
    if (!inTripleDouble && singleTriple) {
      if (singleTriple.length % 2 === 1) {
        inTripleSingle = !inTripleSingle;
      }
      continue;
    }
    if (inTripleDouble || inTripleSingle) {
      continue;
    }

    const indent = leadingIndent(line);

    // Pop any block whose indentation is >= this non-blank code line.
    // Decorators start at the same indent as the declaration they annotate.
    if (trimmed.startsWith('@')) {
      closeDeeperOrEqual(indent, i);
      continue;
    }

    closeDeeperOrEqual(indent, i);

    const parent = stack.length > 0 ? stack[stack.length - 1] : undefined;
    let symbol: ParsedMojoSymbol | undefined;
    let pushToStack = false;

    const typeMatch = line.match(TYPE_DECL_RE);
    if (typeMatch) {
      const kw = typeMatch[2] as
        'struct' | 'class' | 'trait' | 'enum' | 'union';
      const name = typeMatch[3];
      const nameStart = line.indexOf(name, typeMatch[1].length + kw.length);
      symbol = {
        name,
        detail: kw,
        kind: kw,
        indent,
        startLine: i,
        endLine: i,
        selectionStartChar: nameStart,
        selectionEndChar: nameStart + name.length,
        children: [],
      };
      pushToStack = true;
    } else {
      const fnMatch = line.match(FUNC_DECL_RE);
      if (fnMatch) {
        const name = fnMatch[2];
        const tail = fnMatch[3].replace(/:\s*$/, '').trim();
        const nameStart = line.indexOf(name, fnMatch[1].length);
        const insideType = parent !== undefined && isTypeContainer(parent.kind);
        const kind: MojoSymbolKind =
          insideType && name === '__init__'
            ? 'constructor'
            : insideType
              ? 'method'
              : 'function';
        symbol = {
          name,
          detail: tail.length <= 80 ? tail : `${tail.slice(0, 77)}...`,
          kind,
          indent,
          startLine: i,
          endLine: i,
          selectionStartChar: nameStart,
          selectionEndChar: nameStart + name.length,
          children: [],
        };
        pushToStack = true;
      } else if (
        parent &&
        (parent.kind === 'enum' || parent.kind === 'union')
      ) {
        const caseMatch = line.match(CASE_DECL_RE);
        if (caseMatch) {
          const name = caseMatch[2];
          const tail = caseMatch[3].trim();
          const nameStart = line.indexOf(name, caseMatch[1].length + 4);
          symbol = {
            name,
            detail: tail,
            kind: 'enumMember',
            indent,
            startLine: i,
            endLine: i,
            selectionStartChar: nameStart,
            selectionEndChar: nameStart + name.length,
            children: [],
          };
        }
      }

      if (!symbol && parent && isTypeContainer(parent.kind)) {
        const fieldMatch = line.match(FIELD_DECL_RE);
        if (fieldMatch) {
          const name = fieldMatch[2];
          const typeAnnotation = fieldMatch[3].trim();
          const nameStart = line.indexOf(name, fieldMatch[1].length + 3);
          symbol = {
            name,
            detail: typeAnnotation,
            kind: 'field',
            indent,
            startLine: i,
            endLine: i,
            selectionStartChar: nameStart,
            selectionEndChar: nameStart + name.length,
            children: [],
          };
        }
      }

      if (!symbol) {
        const comptimeMatch = line.match(COMPTIME_DECL_RE);
        if (comptimeMatch) {
          const name = comptimeMatch[2];
          const nameStart = line.indexOf(name, comptimeMatch[1].length + 8);
          symbol = {
            name,
            detail: 'comptime',
            kind: 'constant',
            indent,
            startLine: i,
            endLine: i,
            selectionStartChar: nameStart,
            selectionEndChar: nameStart + name.length,
            children: [],
          };
        }
      }
    }

    if (symbol) {
      if (parent) {
        parent.children.push(symbol);
      } else {
        roots.push(symbol);
      }
      if (pushToStack) {
        stack.push(symbol);
      }
    }
  }

  // Close remaining open blocks at the last non-empty line.
  let lastNonEmptyLine = lines.length - 1;
  while (lastNonEmptyLine > 0 && lines[lastNonEmptyLine].trim().length === 0) {
    lastNonEmptyLine--;
  }
  while (stack.length > 0) {
    const closed = stack.pop()!;
    closed.endLine = Math.max(closed.startLine, lastNonEmptyLine);
  }

  return roots;
}
