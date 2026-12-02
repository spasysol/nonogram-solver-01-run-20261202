# Fast Nonogram Solver — 10 puzzles, one deterministic run

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/spasysol/nonogram-solver-01-run-20261202/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/spasysol/nonogram-solver-01-run-20261202/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
![license MIT](https://img.shields.io/badge/license-MIT-green)

**Bounty:** [Build the best nonogram solver — nonogram-solver-01-run-20261202](https://make.fun/bounty/nonogram-solver-01-run-20261202) ($150, free entry)

**A nonogram solver that answers all 10 instances of a set in one run, deterministically, well inside the 60-second wall.**

## How it works

- **Exact line solving, no placement enumeration.** Each row and column is solved with four forward/backward dynamic-programming tables over its clue blocks (prefix/suffix placeability). From those tables every cell is classified as must-fill, must-empty, or still free — so a line with many tiny blocks (the common case in random planted grids, where placement counts run into the trillions) is solved in milliseconds instead of exploding.
- **Dirty-queue propagation.** Lines are re-solved only when a cell they touch changes, until a fixed point. After a single-cell assignment in search, only its row and column (and their knock-ons) are re-solved.
- **Most-constrained-first search.** When propagation stalls, the solver branches on the unfinished line with the fewest unknown cells (ties broken by fewest completions, counted by a capped DP). Lines with very few completions are branched by placement; otherwise it branches on the single cell of that line whose line marginal is farthest from a coin flip, trying the value the line itself favours first.
- **Deterministic budget, no clock.** The search budget is counted in search nodes, never in wall-clock time, and there is no randomness — two executions on the same set write byte-identical outputs. A puzzle whose node budget is exhausted still gets a well-formed grid (unfilled cells become `.`), so every instance is always answered in the stated format.

## Run it

```sh
node main.ts            # reads /input/<id>/puzzle.txt, writes /output/<id>/solution.txt
node main.ts <in> <out> # same, with explicit directories (for local testing)
```

Node 22, plain TypeScript with erasable syntax only, no dependencies, no network, no clock reads.

## Local test results (practice set)

| instance | size | result | time |
| --- | --- | --- | --- |
| i001 | 22×17 | solved | ~0.2 s |
| i002 | 23×20 | solved | ~0.2 s |
| i003 | 30×24 | solved | ~0.2 s |
| i004 | 26×21 | solved | ~0.2 s |
| i005 | 44×43 | not solved (best-effort grid written) | ~2.3 s at node limit |
| i006 | 49×40 | solved | ~0.5 s |
| i007–i010 | 60–65×66–69 | not solved (best-effort grids written) | ~1.3–3.5 s each at node limit |

5 of 10 practice instances solved (500,000 of 1,000,000 points). The line solver itself was verified against brute-force enumeration on 4,000 random small lines with 0 mismatches. The 60–70-cell random grids are near-critical random constraint problems: line solving alone fixes almost nothing on them, single-cell probing fixes ~1 cell in 4,000, and almost every first-row placement is a dead end — so they get a bounded best-effort search instead of eating the whole wall budget.

## Files

- `main.ts` — the whole solver (entrypoint, run as `node /bot/main.ts`)
- `prompt.txt` — the build brief this entry was built from
- `LICENSE` — MIT
