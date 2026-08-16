# Three ways to sum to n

Three implementations of `sum_to_n`, with the complexity of each noted in
[`index.ts`](./index.ts).

```bash
npm install
npm test        # 12 tests
npm run typecheck
```

| | Approach | Time | Space | Largest usable `n` |
| --- | --- | --- | --- | --- |
| `sum_to_n_a` | Iterative | O(n) | O(1) | 134,217,727 |
| `sum_to_n_b` | Closed form, `n(n+1)/2` | O(1) | O(1) | 134,217,727 |
| `sum_to_n_c` | Recursive | O(n) | O(n) | ~8,000, bounded by the call stack |

`sum_to_n_b` is the one to ship. The halving is exact in floating point: `m` and
`m + 1` are consecutive, so their product is always even.

## Assumptions

Documented, not enforced. The three stay plain implementations and the caller is
trusted to stay inside the domain the problem defines.

- **`n` is an integer.** Given `5.5` the three answer `15`, `17.875` and a stack
  overflow, so they agree only inside the stated domain.
- **`|n| <= 134_217_727`**, past which `n(n+1)/2` exceeds
  `Number.MAX_SAFE_INTEGER` and the result silently stops being exact. The
  problem says to assume this holds. A test pins the boundary so the number is
  checked rather than remembered.
- **Negative `n` sums the other way**, so `sum_to_n(-5) === -15`. Returning `0`
  is equally defensible; this makes `sum_to_n(-n) === -sum_to_n(n)` hold, which
  a test pins.

`sum_to_n_c` is included as a genuinely distinct approach. Its stack cost, not
the problem domain, is what bounds it — a test pins that too, so if a future
runtime lifts the limit the comment gets revisited.
