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

export interface ExtractedMojoSignature {
  /** Concise inline signature suitable for `CompletionItem.detail`. */
  detail: string;
  /** Whether the callable accepts at least one non-`self` runtime argument. */
  hasArgs: boolean;
}

const MOJO_CODE_BLOCK_RE = /```mojo\s*\n([\s\S]*?)```/g;
const FUNC_HEAD_RE = /^(?:(?:__)?async\s+)?(?:def|fn)\s+[A-Za-z_]\w*/;

/**
 * Finds the matching closing delimiter (`)` or `]`) starting at `openIndex`.
 */
function findMatchingDelimiter(
  text: string,
  openIndex: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Splits a parameter list by top-level commas (respecting nested brackets/parens).
 */
function splitTopLevelParams(paramsText: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let current = '';

  for (const ch of paramsText) {
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      current += ch;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === ',' && depth === 0) {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        result.push(trimmed);
      }
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail.length > 0) {
    result.push(tail);
  }
  return result;
}

function isSelfParam(param: string): boolean {
  return /^(?:(?:var|imm|mut|out|ref|deinit|read|owned|borrowed|inout)(?:\[[^\]]*\])?\s+)?self(?:\s*:.*)?$/.test(
    param.trim(),
  );
}

/**
 * Extracts a concise inline signature (`detail`) and whether runtime arguments
 * are expected from a `mojo-lsp-server` markdown documentation string.
 */
export function extractSignatureFromMojoDoc(
  markdown: string,
): ExtractedMojoSignature | undefined {
  let lastBlock: string | undefined;
  let match: RegExpExecArray | null;
  MOJO_CODE_BLOCK_RE.lastIndex = 0;
  while ((match = MOJO_CODE_BLOCK_RE.exec(markdown)) !== null) {
    lastBlock = match[1].trim();
  }
  if (!lastBlock) {
    return undefined;
  }

  // Collapse multi-line signatures into a single clean line.
  const firstDecl = lastBlock
    .split(/\n\s*\n/)[0]
    .replace(/\s+/g, ' ')
    .trim();

  const headMatch = firstDecl.match(FUNC_HEAD_RE);
  if (headMatch) {
    let cursor = headMatch[0].length;
    while (cursor < firstDecl.length && firstDecl[cursor] === ' ') {
      cursor++;
    }

    let typeParams = '';
    if (firstDecl[cursor] === '[') {
      const closeBracket = findMatchingDelimiter(firstDecl, cursor, '[', ']');
      if (closeBracket !== -1) {
        typeParams = firstDecl.slice(cursor, closeBracket + 1);
        cursor = closeBracket + 1;
        while (cursor < firstDecl.length && firstDecl[cursor] === ' ') {
          cursor++;
        }
      }
    }

    if (firstDecl[cursor] === '(') {
      const closeParen = findMatchingDelimiter(firstDecl, cursor, '(', ')');
      if (closeParen !== -1) {
        const rawParams = firstDecl.slice(cursor + 1, closeParen).trim();
        const tail = firstDecl.slice(closeParen + 1).trim();

        const params = splitTopLevelParams(rawParams);
        const nonSelfParams = params.filter(
          (p) => p !== '/' && p !== '*' && !isSelfParam(p),
        );
        const displayParams = params.filter((p) => !isSelfParam(p)).join(', ');

        const detail = `${typeParams}(${displayParams})${tail ? ` ${tail}` : ''}`;
        return {
          detail,
          hasArgs: nonSelfParams.length > 0,
        };
      }
    }
  }

  // Non-function declarations (e.g., `var x: Int`, `comptime N = 4`, `struct Foo`).
  if (firstDecl.length > 0 && firstDecl.length <= 120) {
    return {
      detail: firstDecl,
      hasArgs: false,
    };
  }

  return undefined;
}

/**
 * Determines whether accepting a function/method completion at `charIndex` on
 * `lineText` should automatically append call parentheses `()`.
 */
export function shouldAddCallParentheses(
  lineText: string,
  charIndex: number,
): boolean {
  const before = lineText.slice(0, charIndex);
  const after = lineText.slice(charIndex);

  // Don't add parens in import statements, decorator lines, or function defs.
  if (
    /^\s*(?:from\b|import\b|@|(?:(?:__)?async\s+)?(?:def|fn)\s+\w*$)/.test(
      before,
    )
  ) {
    return false;
  }

  // Don't add parens if call parens or generic brackets are already present.
  if (/^\s*[([\]]/.test(after)) {
    return false;
  }

  return true;
}
