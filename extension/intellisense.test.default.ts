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
  extractSignatureFromMojoDoc,
  shouldAddCallParentheses,
} from './lsp/completionHelpers';
import {
  extractPostfixTarget,
  isDecoratorPosition,
  isDunderDefPosition,
  isInCommentOrPlainString,
  isParameterConventionPosition,
} from './completionLogic';
import { parseMojoDocumentSymbols } from './symbolsParser';

suite('IntelliSense helpers', function () {
  test('extracts concise signature and arg presence from mojo-lsp-server docs', function () {
    const zeroArgDoc = [
      '### function `byte_length`',
      '---',
      '```mojo',
      'def byte_length(self) -> Int',
      '```',
    ].join('\n');
    const zero = extractSignatureFromMojoDoc(zeroArgDoc);
    assert.deepStrictEqual(zero, {
      detail: '() -> Int',
      hasArgs: false,
    });

    const multiArgDoc = [
      '### function `find`',
      '---',
      '```mojo',
      'def find(self, substr: StringSpan, start: Int = Int(0)) -> Int',
      '```',
    ].join('\n');
    const multi = extractSignatureFromMojoDoc(multiArgDoc);
    assert.deepStrictEqual(multi, {
      detail: '(substr: StringSpan, start: Int = Int(0)) -> Int',
      hasArgs: true,
    });
  });

  test('determines when to insert call parentheses', function () {
    assert.strictEqual(shouldAddCallParentheses('    s.find', 10), true);
    assert.strictEqual(shouldAddCallParentheses('    s.find()', 10), false);
    assert.strictEqual(
      shouldAddCallParentheses('from std.testing import assert_equal', 36),
      false,
    );
    assert.strictEqual(shouldAddCallParentheses('def compute', 11), false);
    assert.strictEqual(shouldAddCallParentheses('@always_inline', 14), false);
  });

  test('detects comments and plain strings while allowing t-string interpolation', function () {
    assert.strictEqual(isInCommentOrPlainString('    var x = 1'), false);
    assert.strictEqual(isInCommentOrPlainString('    # comment'), true);
    assert.strictEqual(isInCommentOrPlainString('    var s = "hello'), true);
    assert.strictEqual(isInCommentOrPlainString('    print(t"val: '), true);
    assert.strictEqual(
      isInCommentOrPlainString('    print(t"val: {my_var.'),
      false,
    );
    assert.strictEqual(
      isInCommentOrPlainString('    print(t"val: {my_var} tail'),
      true,
    );
  });

  test('extracts rust-analyzer-style postfix receiver expressions', function () {
    const simple = extractPostfixTarget('    value.pr');
    assert.deepStrictEqual(simple, {
      expr: 'value',
      exprStart: 4,
      dotOffset: 9,
      partial: 'pr',
    });

    const chained = extractPostfixTarget('    items[0].compute(a, b).');
    assert.deepStrictEqual(chained, {
      expr: 'items[0].compute(a, b)',
      exprStart: 4,
      dotOffset: 26,
      partial: '',
    });

    assert.strictEqual(extractPostfixTarget('from std.te'), undefined);
    assert.strictEqual(extractPostfixTarget('    var x = 3.'), undefined);
    assert.strictEqual(extractPostfixTarget('    case .rect'), undefined);
    assert.strictEqual(extractPostfixTarget('    return.'), undefined);
  });

  test('detects decorator, dunder, and parameter convention contexts', function () {
    assert.strictEqual(isDecoratorPosition('@'), true);
    assert.strictEqual(isDecoratorPosition('    @fi'), true);
    assert.strictEqual(isDecoratorPosition('var x = a @ b'), false);

    assert.strictEqual(isDunderDefPosition('    def __in'), true);
    assert.strictEqual(isDunderDefPosition('def __init__'), false);

    assert.strictEqual(isParameterConventionPosition('def foo(m'), true);
    assert.strictEqual(isParameterConventionPosition('def foo(self, d'), true);
    assert.strictEqual(
      isParameterConventionPosition('def foo(self, x: Int'),
      false,
    );
  });

  test('builds hierarchical document symbols for Mojo 1.3 constructs', function () {
    const code = `
comptime MAX_SIZE = 64

@fieldwise_init
struct Point[T: Copyable](Copyable):
    var x: T
    var y: T

    def __init__(out self, x: T, y: T):
        self.x = x
        self.y = y

    def norm(self) -> Int:
        return 0

union Shape(Copyable):
    case empty()
    case rect(Int, Int)

    def area(self) -> Float64:
        return 0.0

def main() raises:
    """
    struct FakeInDocstring:
        pass
    """
    pass
`;
    const symbols = parseMojoDocumentSymbols(code);
    assert.deepStrictEqual(
      symbols.map((s) => `${s.kind}:${s.name}`),
      ['constant:MAX_SIZE', 'struct:Point', 'union:Shape', 'function:main'],
    );

    const point = symbols[1];
    assert.deepStrictEqual(
      point.children.map((c) => `${c.kind}:${c.name}`),
      ['field:x', 'field:y', 'constructor:__init__', 'method:norm'],
    );

    const shape = symbols[2];
    assert.deepStrictEqual(
      shape.children.map((c) => `${c.kind}:${c.name}`),
      ['enumMember:empty', 'enumMember:rect', 'method:area'],
    );
  });
});
