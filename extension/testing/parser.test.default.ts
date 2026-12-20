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

import * as assert from 'assert';
import {
  discoverMainFunctionInText,
  discoverMojoTestsInText,
  parseTestSuiteOutput,
  usesTestSuite,
} from './parser';

suite('TestSuite parser', function () {
  test('discovers top-level test functions and ignores docstrings and nested defs', function () {
    const source = `
from std.testing import assert_equal, TestSuite

"""
Example in docstring:
def test_in_docstring() raises:
    pass
"""

def test_addition() raises:
    def test_nested() raises:
        pass
    assert_equal(2 + 2, 4)

fn test_legacy_fn() raises:
    assert_equal(1, 1)

def helper():
    pass

def main() raises:
    TestSuite.discover_tests[__functions_in_module()]().run()
`;
    assert.strictEqual(usesTestSuite(source), true);

    const tests = discoverMojoTestsInText(source);
    assert.deepStrictEqual(
      tests.map((t) => t.name),
      ['test_addition', 'test_legacy_fn'],
    );
    assert.strictEqual(tests[0].line, 9);
    assert.strictEqual(tests[1].line, 14);

    const mainFn = discoverMainFunctionInText(source);
    assert.ok(mainFn);
    assert.strictEqual(mainFn.line, 20);
  });

  test('parses PASS, FAIL (with location), and SKIP lines from TestSuite output', function () {
    const output = `
Running 3 tests for /tmp/test_sample.mojo
    PASS [ 0.002 ] test_pass
    FAIL [ 0.035 ] test_fail
      At /tmp/test_sample.mojo:12:17: AssertionError: \`left == right\` comparison failed:
         left: 4
        right: 5
    SKIP [ 0.001 ] test_skip
--------
Summary [ 0.038 ] 3 tests run: 1 passed , 1 failed , 1 skipped
`;
    const parsed = parseTestSuiteOutput(output);
    assert.strictEqual(parsed.size, 3);

    const pass = parsed.get('test_pass');
    assert.ok(pass);
    assert.strictEqual(pass.status, 'passed');
    assert.strictEqual(pass.durationMs, 2);

    const fail = parsed.get('test_fail');
    assert.ok(fail);
    assert.strictEqual(fail.status, 'failed');
    assert.strictEqual(fail.durationMs, 35);
    assert.ok(fail.message?.includes('AssertionError'));
    assert.ok(fail.message?.includes('right: 5'));
    assert.deepStrictEqual(fail.location, {
      filePath: '/tmp/test_sample.mojo',
      line: 11,
      column: 16,
    });

    const skip = parsed.get('test_skip');
    assert.ok(skip);
    assert.strictEqual(skip.status, 'skipped');
    assert.strictEqual(skip.durationMs, 1);

    // Mojo 1.3.0 emits lowercase pass/fail/skip labels.
    const v13Output = `
Running 2 tests for /tmp/test_v13.mojo
    pass [ 0.001 ] test_v13_pass
    fail [ 0.005 ] test_v13_fail
      At /tmp/test_v13.mojo:4:5: AssertionError: boom
`;
    const parsed13 = parseTestSuiteOutput(v13Output);
    assert.strictEqual(parsed13.get('test_v13_pass')?.status, 'passed');
    assert.strictEqual(parsed13.get('test_v13_fail')?.status, 'failed');
  });
});
