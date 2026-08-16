import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { sum_to_n_a, sum_to_n_b, sum_to_n_c } from './index';

const implementations = [
  ['sum_to_n_a', sum_to_n_a],
  ['sum_to_n_b', sum_to_n_b],
  ['sum_to_n_c', sum_to_n_c],
] as const;

// Known sums rather than the formula under test, so a bug cannot validate itself.
const expected = new Map<number, number>([
  [0, 0],
  [1, 1],
  [2, 3],
  [3, 6],
  [5, 15],
  [10, 55],
  [100, 5050],
  [1000, 500500],
]);

for (const [name, sumToN] of implementations) {
  describe(name, () => {
    test('matches known sums', () => {
      for (const [n, sum] of expected) {
        assert.equal(sumToN(n), sum, `${name}(${n})`);
      }
    });

    test('sums negatives in the opposite direction', () => {
      for (const [n, sum] of expected) {
        if (n === 0) continue; // -0, already covered above

        assert.equal(sumToN(-n), -sum, `${name}(${-n})`);
      }
    });

    test('satisfies sum(n) === sum(n - 1) + n', () => {
      for (let n = 1; n <= 200; n++) {
        assert.equal(sumToN(n), sumToN(n - 1) + n, `${name}(${n})`);
      }
    });
  });
}

describe('across implementations', () => {
  test('all three agree where the recursive one can reach', () => {
    for (let n = -500; n <= 500; n++) {
      assert.equal(sum_to_n_a(n), sum_to_n_b(n), `a and b disagree at ${n}`);
      assert.equal(sum_to_n_b(n), sum_to_n_c(n), `b and c disagree at ${n}`);
    }
  });

  // Pins the domain in the header comment, so the bound is checked rather than
  // remembered.
  test('134_217_727 is the largest input with an exact result', () => {
    const n = 134_217_727;
    const sum = sum_to_n_b(n);

    assert.equal(sum_to_n_a(n), sum);
    assert.ok(Number.isSafeInteger(sum));
    assert.ok(!Number.isSafeInteger(sum + n + 1));
  });

  test('only the recursive one runs out of stack inside the domain', () => {
    assert.throws(() => sum_to_n_c(1_000_000), RangeError);
    assert.doesNotThrow(() => sum_to_n_a(1_000_000));
    assert.doesNotThrow(() => sum_to_n_b(1_000_000));
  });
});
