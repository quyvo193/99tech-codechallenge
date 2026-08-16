// sum_to_n(5) === 1 + 2 + 3 + 4 + 5 === 15
//
// Assumes an integer `n` with |n| <= 134_217_727, past which n(n+1)/2 exceeds
// Number.MAX_SAFE_INTEGER and the result stops being exact. A negative `n` sums
// in the opposite direction, so sum_to_n(-5) === -15.

// O(n) time, O(1) space.
export function sum_to_n_a(n: number): number {
  const sign = n < 0 ? -1 : 1;
  let sum = 0;

  for (let i = 1; i <= n * sign; i++) {
    sum += i;
  }

  return sum * sign;
}

// O(1) time, O(1) space.
export function sum_to_n_b(n: number): number {
  const m = Math.abs(n);

  return (Math.sign(n) * m * (m + 1)) / 2;
}

// O(n) time, O(n) space — one stack frame per term, so it overflows around
// n = 8_000, well inside the domain above.
export function sum_to_n_c(n: number): number {
  if (n === 0) return 0;

  return n + sum_to_n_c(n > 0 ? n - 1 : n + 1);
}
