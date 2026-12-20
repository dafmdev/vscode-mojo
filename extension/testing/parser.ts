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

export interface DiscoveredMojoTest {
  name: string;
  /** 0-based line index where `def test_*` / `fn test_*` is declared. */
  line: number;
  /** 0-based start character of the test function name. */
  startChar: number;
  /** 0-based end character of the test function name. */
  endChar: number;
}

export interface DiscoveredMainFunction {
  /** 0-based line index where `def main` / `fn main` is declared. */
  line: number;
  startChar: number;
  endChar: number;
}

export interface ParsedTestResult {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  durationMs: number;
  message?: string;
  location?: {
    filePath: string;
    /** 0-based line index */
    line: number;
    /** 0-based character index */
    column: number;
  };
}

const TOP_LEVEL_TEST_RE = /^(?:(?:__)?async\s+)?(?:def|fn)\s+(test_\w+)\s*\(/;
const TOP_LEVEL_MAIN_RE = /^(?:(?:__)?async\s+)?(?:def|fn)\s+(main)\s*\(/;
const TEST_SUITE_MARKER_RE = /\bTestSuite\b/;
const RESULT_LINE_RE =
  /^\s*(PASS|FAIL|SKIP)\s+\[\s*([0-9]+(?:\.[0-9]+)?)\s*\]\s+(\S+)\s*$/i;
const SUMMARY_SEPARATOR_RE = /^-{4,}\s*$/;
const AT_LOCATION_RE = /^\s*At\s+(.+?):(\d+):(\d+):\s*(.*)$/;

/**
 * Returns true if the document text appears to use `std.testing.TestSuite`.
 */
export function usesTestSuite(text: string): boolean {
  return TEST_SUITE_MARKER_RE.test(text);
}

/**
 * Discovers top-level `def test_*` / `fn test_*` functions in Mojo source text.
 */
export function discoverMojoTestsInText(text: string): DiscoveredMojoTest[] {
  const lines = text.split(/\r?\n/);
  const tests: DiscoveredMojoTest[] = [];
  let inTripleDouble = false;
  let inTripleSingle = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Rudimentary tracking for multiline docstrings so commented-out examples
    // inside `"""..."""` are not mistaken for real test functions.
    const doubleTripleMatches = line.match(/"""/g);
    if (!inTripleSingle && doubleTripleMatches) {
      if (doubleTripleMatches.length % 2 === 1) {
        inTripleDouble = !inTripleDouble;
      }
      continue;
    }
    const singleTripleMatches = line.match(/'''/g);
    if (!inTripleDouble && singleTripleMatches) {
      if (singleTripleMatches.length % 2 === 1) {
        inTripleSingle = !inTripleSingle;
      }
      continue;
    }
    if (inTripleDouble || inTripleSingle) {
      continue;
    }

    const match = line.match(TOP_LEVEL_TEST_RE);
    if (match) {
      const name = match[1];
      const startChar = line.indexOf(name);
      tests.push({
        name,
        line: i,
        startChar,
        endChar: startChar + name.length,
      });
    }
  }

  return tests;
}

/**
 * Discovers top-level `def main(` / `fn main(` in Mojo source text.
 */
export function discoverMainFunctionInText(
  text: string,
): DiscoveredMainFunction | undefined {
  const lines = text.split(/\r?\n/);
  let inTripleDouble = false;
  let inTripleSingle = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const doubleTripleMatches = line.match(/"""/g);
    if (!inTripleSingle && doubleTripleMatches) {
      if (doubleTripleMatches.length % 2 === 1) {
        inTripleDouble = !inTripleDouble;
      }
      continue;
    }
    const singleTripleMatches = line.match(/'''/g);
    if (!inTripleDouble && singleTripleMatches) {
      if (singleTripleMatches.length % 2 === 1) {
        inTripleSingle = !inTripleSingle;
      }
      continue;
    }
    if (inTripleDouble || inTripleSingle) {
      continue;
    }

    const match = line.match(TOP_LEVEL_MAIN_RE);
    if (match) {
      const name = match[1];
      const startChar = line.indexOf(name);
      return {
        line: i,
        startChar,
        endChar: startChar + name.length,
      };
    }
  }

  return undefined;
}

/**
 * Parses stdout/stderr produced by Mojo 1.2/1.3's `std.testing.TestSuite`.
 *
 * Example input:
 * ```text
 * Running 2 tests for /path/to/test_foo.mojo
 *     PASS [ 0.001 ] test_pass
 *     FAIL [ 0.030 ] test_fail
 *       At /path/to/test_foo.mojo:7:17: AssertionError: ...
 *          left: 4
 *         right: 5
 * --------
 * Summary [ 0.030 ] 2 tests run: 1 passed , 1 failed , 0 skipped
 * ```
 */
export function parseTestSuiteOutput(
  output: string,
): Map<string, ParsedTestResult> {
  const results = new Map<string, ParsedTestResult>();
  const lines = output.split(/\r?\n/);

  let currentFailure: ParsedTestResult | undefined;
  let failureLines: string[] = [];

  const flushFailure = () => {
    if (currentFailure) {
      const trimmed = failureLines.join('\n').trim();
      if (trimmed.length > 0) {
        currentFailure.message = trimmed;
      }
      currentFailure = undefined;
      failureLines = [];
    }
  };

  for (const line of lines) {
    if (SUMMARY_SEPARATOR_RE.test(line)) {
      flushFailure();
      continue;
    }

    const resultMatch = line.match(RESULT_LINE_RE);
    if (resultMatch) {
      flushFailure();
      const rawStatus = resultMatch[1].toUpperCase();
      const durationSec = parseFloat(resultMatch[2]);
      const name = resultMatch[3];
      const status: ParsedTestResult['status'] =
        rawStatus === 'PASS'
          ? 'passed'
          : rawStatus === 'FAIL'
            ? 'failed'
            : 'skipped';
      const parsed: ParsedTestResult = {
        name,
        status,
        durationMs: Math.round(durationSec * 1000),
      };
      results.set(name, parsed);
      if (status === 'failed') {
        currentFailure = parsed;
        failureLines = [];
      }
      continue;
    }

    if (currentFailure) {
      const locMatch = line.match(AT_LOCATION_RE);
      if (locMatch && !currentFailure.location) {
        currentFailure.location = {
          filePath: locMatch[1],
          line: Math.max(0, parseInt(locMatch[2], 10) - 1),
          column: Math.max(0, parseInt(locMatch[3], 10) - 1),
        };
      }
      failureLines.push(line);
    }
  }

  flushFailure();
  return results;
}
