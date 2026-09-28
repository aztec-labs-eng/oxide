# @oxide/e2e-coverage

This package records which production code the e2e suites reach. The CI report shows the production code that no e2e test runs. It does not measure if a test checks the result.

## What it measures

- **Solidity (L1).** The collector traces the transactions that each suite sends to its anvil, and maps each executed program counter through the forge source map to a source range. It measures the normal optimized build that the suites deploy.
- A **unit** is a function, constructor, fallback, receive or modifier of a measured file, for example `l1-contracts/src/periphery/ThreePoolLib.sol:ThreePoolLib.swapToDai(address)`. The inventory comes from the AST, so a contract that no suite deploys is in the report.
- An **anchor** is a source range that the optimized bytecode maps to. The index ignores the ranges of contracts, functions and blocks. It marks the anchors that construct an error (a revert, or the error argument of `require`).
- **Noir (entrypoint reach).** A private or utility function counts when an in-process PXE runs its circuit. A public function counts when a transaction enqueues a call to it, and the transaction is mined and its execution succeeds. The collector resolves those calls in `RollupSetup.teardown()`, while the node still runs (`flushL2`). The unit is `noir:<Contract>.<function>`. The aztec-nr macro functions are not units, and public view functions are not gated. Nested public-to-public calls are not seen.
- **TypeScript (report only).** jest collects V8 coverage of the services that the suites load in their process: the relayer, the resolver service, the snapshot service, oxide-client, oxide-lib, the enclave, l1-contracts, resolver-lib and `scripts/src/lib`. The source maps take the lines from `dest` back to `src`. A file that no suite loads is in the report with no line run. Generated sources (the l1-contracts ABI bindings, `*.gen.ts` and `generated/` directories) are left out, because an import runs all of their lines. Code in worker threads is not measured, and a test that calls a production helper directly counts as reach.

## Status of a unit

The optimizer shares identical code blocks between functions, and the source map names only one of them. So an anchor that ran does not prove that its unit ran. A unit ran when:

- its dispatcher entry point ran. Each external or public function has its own entry point, the jump target of its selector in the dispatcher;
- one of its anchors ran, and it is a constructor, fallback or receive, or a unit with no entry point that is an override or that no measured unit refers to (any caller is outside the measured code);
- one of its anchors ran, and a unit that ran refers to it by name.

| Status | Meaning |
|---|---|
| covered | The unit ran, and every anchor that does not construct an error ran. |
| partial | The unit ran, and some of its anchors did not. This is an inference: the optimizer can move code between ranges. |
| uncovered | The unit did not run. |
| unmapped | The unit has no anchor and did not run, for example because the optimizer removed it. This is no evidence either way. |

External and public `view` and `pure` functions are not gated, because the suites mostly reach them through `eth_call`, which the collector does not see.

The report also gives, for each unit, the statements that have no anchor ("k of n statements unmapped").

## Run it locally

The index needs the AST in the forge artifacts, so build with `FOUNDRY_AST=true`. It does not change the bytecode.

```sh
FOUNDRY_AST=true ./bootstrap.sh
cd yarn-project
yarn workspace @oxide/end-to-end run test:e2e:coverage sipa_recovery
node e2e-coverage/bin/e2e_coverage.mjs merge --shards <dir> --index end-to-end/coverage/index.json \
  --suites sipa_recovery --out /tmp/e2e-coverage --report-only --comment /tmp/e2e-coverage/comment.md
```

`test:e2e:coverage` builds the index (`e2e_coverage.mjs index`) when the forge build, the Noir artifacts or the config changed. Then it runs one suite with the coverage test environment. It writes the shard files to `$E2E_COVERAGE_DIR` (default `end-to-end/coverage/shard`). The merge reads the directories below `--shards` that contain a `shard.json` (`{"suite": ..., "testOutcome": "passed" | "failed"}`). CI writes that file.

## Test this package

From `yarn-project`, run `yarn workspace @oxide/e2e-coverage run test`. This command builds the Solidity fixtures before Jest starts. It requires the Aztec toolchain version in `aztec-toolchain.sh` and Solidity compiler 0.8.30, which Forge downloads if it is not installed. The generated `fixtures/forge-project/cache/` and `out/` directories are ignored by Git. If you run Jest directly, run `yarn-project/e2e-coverage/fixtures/forge-project/build.sh` from the repository root first.

## In CI

`ci-e2e` runs coverage in three cases. The rest of the time, the shards run plain `test:e2e`.

- The weekly run on main, on Mondays at 04:00 UTC.
- A PR with the `e2e-coverage` label. When the label is added, `ci-draft` dispatches a coverage run. Each later push runs coverage while the PR has the label.
- A manual dispatch: `gh workflow run ci-e2e.yml --ref <branch> -f coverage=true`. Add `-f diff_base=<commit>` for the changed-code section, and `-f pr=<number>` for the PR comment.

The `e2e coverage` job writes the report to the run summary and to the `e2e-coverage-merged` artifact. On a PR, the `e2e coverage comment` job posts the report as one comment. It says when the collection is not valid or a suite failed. It gives the changed code that no suite fully reaches, and the totals of each layer with a percent. Each later run updates it. A fork PR gets no comment, because its token cannot write.

## How it runs

1. `wrapAnvil(anvil, rpcUrl)` starts a collector. Code that exists at that moment is not measured. The suites call it through `RollupSetup` (after the Aztec setup) and `test_utils/anvil.ts`.
2. The anvil stop is deferred. After the last hook of the test file, the jest environment traces every block once, maps the hits to anchors, stops anvil, and writes `l1-hits.json` and `l1-meta.json`, and `l2-hits.json` and `l2-meta.json` for Noir.
3. jest writes the TS coverage to `ts/lcov.info` in the same directory.
4. The merge unions the anchors and the TS lines of the valid shards and writes `lcov.info` (L1 and TS, repo-relative paths), `report.json` and the job summary.

## Validity

The merge fails when the data of a suite whose tests passed is not complete. Missing data never reads as "not reached". A shard is valid when:

- it has one `shard.json`, `l1-hits.json` from the same index, `ts/lcov.info`, and at least one collector;
- each collector finished, traced every block of its interval, and saw no bad frame;
- each create matches an artifact, a supported clone template, the code of a forge project in `l1.externalProjects` (by its solc metadata), or an entry in `l1.externalCreates`;
- each contract that a matched create made runs the runtime of the same artifact;
- no cheat code reorged L1. The collector does not support reorgs;
- where Noir applies (every suite not in `l2.notApplicable`), `flushL2` resolved every accepted transaction on its node, with no failed lookup.

## Gap list

`--gaps` names a list of units that may be worse than covered: `<unit> <partial|uncovered|unmapped>  # <reason>`. `write-gaps` builds it from the `report.json` of several complete runs. The gap list decides the result only without `--report-only`. The summary shows the gap list check only in that mode.

## Limits

- The collector does not see `eth_call`.
- The partial status is an inference, not a branch analysis.
- A new branch in a unit that the gap list allows as partial does not fail. The changed-units section of the summary shows it.
- The TS report is never gated. The summary lists the TS files that run no line, and the changed TS lines that no suite runs.
- Reach is not assertion: a function can run while no test checks its result.
