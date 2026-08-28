# Bootstrap performance

Before: [`fdd2779b`](https://github.com/aztec-labs-eng/oxide/commit/fdd2779b4ae68e81f70ae817c3d5d605e08571a1), the parent of optimization PR #559.

After: [`504d7ed7`](https://github.com/aztec-labs-eng/oxide/commit/504d7ed741649b1b4f9ec6e2cd77b5f3c8cbb244), the stack tip at PR #574.

## Local

| Scenario                        | Before | After |      Saved |
| ------------------------------- | -----: | ----: | ---------: |
| Full bootstrap, fresh worktree  |   4:15 |  3:21 | 0:54 (21%) |
| Full bootstrap, unchanged rerun |   2:28 |  0:58 | 1:31 (61%) |
| TypeScript build, clean outputs |   1:50 |  0:53 | 0:57 (52%) |
| Noir build, clean outputs       |   1:55 |  1:02 | 0:53 (46%) |
| Noir build, unchanged rerun     |   0:25 |  0:13 | 0:12 (49%) |
| Noir build, one semantic edit   |   0:40 |  0:28 | 0:12 (30%) |

Runs used fresh detached worktrees on one Linux host. External download caches stayed warm. The Noir edit renamed a function parameter; the artifact mtime confirmed a rebuild.

## GitHub Actions

| Scenario            | Before | After |      Saved |
| ------------------- | -----: | ----: | ---------: |
| Prettier job        |   1:55 |  0:36 | 1:19 (69%) |
| Forge job           |   4:00 |  3:17 | 0:43 (18%) |
| Lint bootstrap step |   6:10 |  4:07 | 2:03 (33%) |
| Full lint job       |  11:16 |  9:06 | 2:10 (19%) |
| Jest bootstrap step |   6:08 |  4:21 | 1:47 (29%) |
| E2E build job       |   7:16 |  6:38 |  0:38 (9%) |
| Required-check gate |  15:52 | 13:51 | 2:01 (13%) |

CI values are successful job wall times and exclude queueing. The after run hit the Node modules cache and missed the Noir build cache.
