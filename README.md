# Coding Challenge

Solutions to problems 4, 5 and 6. Each lives in its own directory with its own
README.

|     | Problem                  | Directory                        | What is there                                                              |
| --- | ------------------------ | -------------------------------- | -------------------------------------------------------------------------- |
| 4   | Three ways to sum to `n` | [`src/problem4`](./src/problem4) | Three implementations with complexity notes, plus tests                    |
| 5   | A crude server           | [`src/problem5`](./src/problem5) | Express + TypeScript + SQLite CRUD API, with integration tests             |
| 6   | Architecture             | [`src/problem6`](./src/problem6) | Specification for a live scoreboard module                                 |

[**`ASSUMPTIONS.md`**](./ASSUMPTIONS.md) declares what each problem left open
and what was assumed in its place — read it first if you are assessing whether
the solutions answer the right question. Problem 6 needs it most: it withholds
what the scoring action is, which makes its authorisation requirement
unimplementable as literally stated.

## Quick start

```bash
# Problem 4
cd src/problem4 && npm install && npm test

# Problem 5
cd src/problem5 && npm install && npm run dev
cd src/problem5 && npm test

# Problem 6
open src/problem6/README.md
```

Problems 4 and 5 need Node.js 20+.

## Notes

**Everything here runs.** Problem 4's 12 tests and problem 5's 52 tests pass,
both projects typecheck and lint clean, and problem 5's health check and
graceful shutdown were verified against the running server. Problem 5's
throughput claims come from `npm run bench`, which a reviewer can rerun; see
[Capacity](./src/problem5/README.md#capacity).

**Where the interesting decisions are.** Each README has a section recording
the reasoning behind choices a reviewer would otherwise have to
reverse-engineer, and what was deliberately left out:

- Problem 4 — the domain the three implementations share, and why the
  recursive variant is included despite being unshippable.
- Problem 5 — [Design notes](./src/problem5/README.md#design-notes) and
  [What I would add next](./src/problem5/README.md#what-i-would-add-next).
- Problem 6 — [Improvements and open
  questions](./src/problem6/README.md#improvements-and-open-questions),
  including four questions that need a product owner rather than an engineer.
