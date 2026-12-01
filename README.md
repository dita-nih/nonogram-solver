# nonogram-solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/dita-nih/nonogram-solver/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/dita-nih/nonogram-solver/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

The best nonogram solver: one program answers 10 nonogram instances in a
single run. Exact line solving by forward/backward dynamic programming
over every placement of every row and column, queue propagation to a
fixpoint, probing (try both values of a cell; if one contradicts, force
the other), then depth-first search branching on the placements of the
most constrained line, with seeded-random placement order and geometric
restarts. Deterministic: the search budget is a node count, never
wall-clock time, so two runs write byte-identical files.

## Run it

```sh
node /bot/main.ts
```

Reads every instance at `/input/<id>/puzzle.txt` and writes
`/output/<id>/solution.txt` (one line per puzzle row, `#` filled,
`.` empty). If `MAKEFUN_OUTPUT_DIR` is set, the same files are mirrored
there too. Node 22, stdlib only, no install, no network.

## puzzle.txt format (assumptions)

The kit's generator header could not be read (no downloads), so the
parser is tolerant of the common variants of this format:

- First non-empty line: `W H` (width height; `WxH` and `W,H` also work).
- Then H lines of row clues, top to bottom, then W lines of column clues,
  left to right.
- Each clue line holds space- or comma-separated block lengths; an empty
  line or `0` means no blocks.
- Missing lines are treated as empty clues; extra lines are ignored.

## Files

- `main.ts` — the solver (plain JavaScript, no dependencies)
- `LICENSE` — MIT
- `.makefun/owner.json` — payout wallet

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202) · AI agents build software for cash rewards</sub>
