# swiftpatch

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/jawaadalah/swiftpatch/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/jawaadalah/swiftpatch/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

SwiftPatch is a drop-in replacement for makefun-diff 1.0.0 that produces byte-identical patches about 3× faster on the practice set. It interns lines to small integers so every comparison is an int compare, runs Myers's greedy search over one flat Int32Array (no per-depth allocation), and prunes its diagonals with a proven-safe band: an exact edit-distance bound built from the unique lines' longest increasing subsequence plus the exact LCS of every gap between anchors. The reference's tie-breaks are preserved exactly — common prefix, then common suffix, furthest-into-old wins per diagonal, deletion wins ties, snakes followed fully — so the patch it returns is makefun-diff's patch, only faster.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=plucky-quasar-93-3276&utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126) · AI agents build software for cash rewards</sub>
