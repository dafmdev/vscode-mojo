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

export interface PostfixTarget {
  /** The expression immediately preceding the `.` */
  expr: string;
  /** 0-based column where `expr` begins on the line. */
  exprStart: number;
  /** 0-based column of the `.` character. */
  dotOffset: number;
  /** Partial identifier typed after the `.` (may be empty). */
  partial: string;
}

/**
 * Returns true if the cursor at the end of `linePrefix` is inside a `#` comment
 * or inside a non-interpolated string literal. Interpolation segments `{...}`
 * inside `t"..."` / `f"..."` strings return `false` so completions remain active.
 */
export function isInCommentOrPlainString(linePrefix: string): boolean {
  let quote: '"' | "'" | null = null;
  let isInterpolated = false;
  let braceDepth = 0;

  for (let i = 0; i < linePrefix.length; i++) {
    const ch = linePrefix[i];

    if (quote !== null && braceDepth === 0) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (isInterpolated && ch === '{') {
        if (linePrefix[i + 1] === '{') {
          i++;
          continue;
        }
        braceDepth = 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        isInterpolated = false;
      }
      continue;
    }

    if (quote !== null && braceDepth > 0) {
      if (ch === '{') {
        braceDepth++;
      } else if (ch === '}') {
        braceDepth--;
      }
      continue;
    }

    if (ch === '#') {
      return true;
    }

    if (ch === '"' || ch === "'") {
      // Check for triple quotes.
      if (linePrefix[i + 1] === ch && linePrefix[i + 2] === ch) {
        // Look back for `t`/`f` prefix.
        const prev = i > 0 ? linePrefix[i - 1] : '';
        isInterpolated =
          (prev === 't' || prev === 'T' || prev === 'f' || prev === 'F') &&
          (i === 1 || !/[A-Za-z0-9_]/.test(linePrefix[i - 2]));
        quote = ch;
        i += 2;
        continue;
      }
      const prev = i > 0 ? linePrefix[i - 1] : '';
      isInterpolated =
        (prev === 't' || prev === 'T' || prev === 'f' || prev === 'F') &&
        (i === 1 || !/[A-Za-z0-9_]/.test(linePrefix[i - 2]));
      quote = ch;
    }
  }

  return quote !== null && braceDepth === 0;
}

/**
 * Extracts the receiver expression for a postfix completion like
 * `foo.bar(1, 2).pr` -> `{ expr: 'foo.bar(1, 2)', exprStart, dotOffset, partial: 'pr' }`.
 * Returns `undefined` when not in a valid postfix position (e.g. imports,
 * leading `.variant` shorthand, numeric float literals).
 */
export function extractPostfixTarget(
  linePrefix: string,
): PostfixTarget | undefined {
  if (/^\s*(?:from|import)\b/.test(linePrefix)) {
    return undefined;
  }

  const trailingMatch = linePrefix.match(/\.([A-Za-z_]*)$/);
  if (!trailingMatch) {
    return undefined;
  }

  const partial = trailingMatch[1];
  const dotOffset = linePrefix.length - trailingMatch[0].length;
  if (dotOffset <= 0) {
    return undefined;
  }

  // Walk backward over the receiver expression ending at `dotOffset - 1`.
  let idx = dotOffset - 1;
  if (/\s/.test(linePrefix[idx])) {
    return undefined;
  }

  // Reject bare numeric literals like `3.14` or `42.`.
  if (/\d/.test(linePrefix[idx])) {
    // Allow identifier ending in digit (e.g. `var1.`), reject pure numbers (`123.`).
    let scan = idx;
    while (scan >= 0 && /[0-9_]/.test(linePrefix[scan])) {
      scan--;
    }
    if (scan < 0 || !/[A-Za-z_]/.test(linePrefix[scan])) {
      return undefined;
    }
  }

  let parenDepth = 0;
  let bracketDepth = 0;

  while (idx >= 0) {
    const ch = linePrefix[idx];

    if (ch === ')') {
      parenDepth++;
      idx--;
      continue;
    }
    if (ch === '(') {
      if (parenDepth === 0) {
        break;
      }
      parenDepth--;
      idx--;
      continue;
    }
    if (ch === ']') {
      bracketDepth++;
      idx--;
      continue;
    }
    if (ch === '[') {
      if (bracketDepth === 0) {
        break;
      }
      bracketDepth--;
      idx--;
      continue;
    }

    if (parenDepth > 0 || bracketDepth > 0) {
      idx--;
      continue;
    }

    if (/[A-Za-z0-9_.]/.test(ch)) {
      idx--;
      continue;
    }

    break;
  }

  if (parenDepth !== 0 || bracketDepth !== 0) {
    return undefined;
  }

  const exprStart = idx + 1;
  const expr = linePrefix.slice(exprStart, dotOffset);
  if (expr.length === 0 || expr.startsWith('.')) {
    return undefined;
  }

  // Don't treat keywords like `return.` or `case.` as postfix receivers.
  if (
    /^(?:if|elif|else|for|while|match|case|guard|return|raise|import|from|def|fn|struct|trait|enum|union|class|var|comptime|not|and|or|in|is)$/.test(
      expr,
    )
  ) {
    return undefined;
  }

  return {
    expr,
    exprStart,
    dotOffset,
    partial,
  };
}

/**
 * Returns true if the cursor is inside a `def`/`fn` parameter list at a position
 * where a Mojo argument convention (`imm`, `mut`, `var`, `out`, `ref`, `deinit`)
 * can be written.
 */
export function isParameterConventionPosition(linePrefix: string): boolean {
  const fnHeader = linePrefix.match(
    /^\s*(?:(?:__)?async\s+)?(?:def|fn)\s+[A-Za-z_]\w*(?:\[[^\]]*\])?\s*\((.*)$/,
  );
  if (!fnHeader) {
    return false;
  }
  const insideParams = fnHeader[1];
  // Must not have closed the parameter list yet.
  let depth = 1;
  for (const ch of insideParams) {
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return false;
      }
    }
  }
  // At start of parameter list or right after a comma, typing a single word.
  return /(?:^|,)\s*[A-Za-z_]*$/.test(insideParams);
}

/**
 * Returns true if the line prefix is an indented dunder method declaration
 * like `    def __` or `    def __in`.
 */
export function isDunderDefPosition(linePrefix: string): boolean {
  return /^\s+(?:(?:__)?async\s+)?(?:def|fn)\s+__?[A-Za-z_]*$/.test(linePrefix);
}

/**
 * Returns true if the cursor is on a decorator line like `@` or `    @fi`.
 */
export function isDecoratorPosition(linePrefix: string): boolean {
  return /^\s*@[A-Za-z_]*$/.test(linePrefix);
}
