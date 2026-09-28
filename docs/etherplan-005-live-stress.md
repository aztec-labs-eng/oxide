# Etherplan 0.0.5-beta split-project local stress test

Tested on 2026-09-27 with Node 24.16.0, Etherplan 0.0.5-beta, Aztec 5.2.0's disposable L1 chain 31337, and the already built Oxide L1 artifacts. The repeatable runner is [`tools/deploy/stress_etherplan_005.mjs`](../tools/deploy/stress_etherplan_005.mjs). Full plans, apply and verify output, error diagnostics, and result summaries are in ignored `.context/etherplan-live-005/` in this workspace.

The five releases now use a required `main.ethp` and a `variables.ethp`. Four larger releases place contracts, externals, checks, and calls in root-level files grouped by purpose. The one-contract L1 operations release uses `executor.ethp`. Etherplan combines declarations across files; each project validated and compiled. After moving variables from `main.ethp` to `variables.ethp`, canonical compiled JSON matched the tested pre-move output for all five projects. The same chain then produced all-reuse plans and passed verification for all five. The eight recorded inter-release addresses and code hashes matched the 0.0.4-beta rehearsal on the equivalent local genesis.

## Live apply and workspace results

| Release | Fresh plan | Apply, verify, repeat plan |
| --- | ---: | --- |
| Core | 11 deploys | Passed; all reuse on repeat |
| L1 operations | 1 deploy | Passed; all reuse on repeat |
| Stealth deposit | 2 deploys, 1 owner call | Passed; all reuse on repeat |
| Name registration | 6 deploys, 3 owner calls | Passed; all reuse on repeat |
| Resolver | 4 deploys | Passed; all reuse on repeat |

The runner used the deployment helper for plan, apply, and verify, with live `--var` address and code-hash overrides between releases. It made a test-only `OxidePortal.initialize(bytes32)` call with a field-valid dummy L2 address before planning the downstream releases. This exercises the L1 initialized check; it does not prove an L2 token deployment.

A second `stress` workspace used a relative `--var-file`, a different executor salt, and a temporary `canary.ethp` file. It deployed two contracts from the combined project, verified them, and produced an all-reuse repeat plan. The `local` executor was `0xb79e4a80b765e3a336e9b21f2a3d3e77682fa489`, while the `stress` executor was `0x780dd60cb22ade1271b6160918b769f59da43588`; the canary was `0x06a82fd0cf840af51c46ce2b40b83ddca1351f30`. Workspace state and output addresses remained separate.

## Expected failures

| Scenario | Observed result |
| --- | --- |
| Duplicate contract declaration in another `.ethp` file | Validation failed and named both source locations. |
| Reference to a missing contract from a split file | Validation failed with the split filename and missing reference. |
| No `main.ethp` | Project command failed before validation. |
| Wrong chain ID | Plan rejected chain 31337 versus requested chain 1. |
| Wrong live underlying code hash | Plan exited with conflicts on the external, FPC funder, Portal, and withdrawal executor. |
| Removed `--spec` option | CLI rejected the option. |
| Edit `portal.ethp` after saving a plan | Apply stopped with `stale-spec` before signing; restoring the file allowed verification. |

The test does not cover AWS backends, production signers, finality, or application-level deposits, registrations, and resolver proofs. Those were outside this CLI upgrade. The [0.0.4-beta stress report](etherplan-004-live-stress.md) records the broader earlier L1 mutation matrix.

## Parallel deployer helper check

The helper was also tested on disposable Anvil chain 31337 at port 8546 with
two funded deployers and two `OperationExecutor` contracts marked
`sender_independent = true` in a scratch split project. A `--parallel` plan
pinned both addresses, and `schedule` assigned the two contracts to different
signers in one batch. Apply, verify, and an all-reuse repeat plan passed.
Supplying only one private key failed before any transaction was sent. Applying
without `--parallel` also failed because it differed from the saved plan.
Evidence is in ignored `.context/etherplan-parallel-test/` in this workspace.
The checked-in Oxide release resources are not yet marked sender independent.

## Reproduce

Install dependencies with `corepack yarn install --immutable`, then build the L1 artifacts using the
[core](deployment-pipeline.md), [L1 operations](l1-operations-deployment.md),
[stealth](stealth-deposit-deployment.md), [name registration](name-registration-deployment.md),
and [resolver](resolver-deployment.md) build commands. Start
`aztec start --local-network` in another terminal with a fresh local genesis.
From the repository root, run:

```sh
corepack yarn deploy:build
corepack yarn etherplan:stress
```

The runner expects empty `.etherplan/` state directories for that fresh chain and uses only the standard first Anvil test key. It writes its result summary to `.context/etherplan-live-005/results.json`. Do not use that key or the test-only Portal binding on a persistent network.
