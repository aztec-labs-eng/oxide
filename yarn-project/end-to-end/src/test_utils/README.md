# e2e test harness

This directory holds the harness that the e2e suites use. It has one topology root, domain fixtures that you build on that root, and standalone knobs. Use this page to find where a helper goes and how to add a scenario.

## Topology root

`RollupSetup` (`rollup/rollup_setup.ts`) is the topology root of the suites here. It starts anvil, deploys the L1 contracts, starts the Aztec node, and funds the test accounts. It also controls the chain: it adds L2 blocks, makes Inbox messages consumable, and proves epochs.

`RollupRoot` (`rollup/rollup_setup.ts`) is the part of a root that the portal, TEE, L1 and RPC fixtures read. `RollupSetup` implements it. A client of this harness can give a root on another node, for example the in-process light node of zk.money. The passkey account helpers (`rollup/passkey_accounts.ts`) and `getArchiveRootForReceipt` work on any `RollupRoot`.

A suite selects a mode first:

| Mode                 | Use it for                                                                    |
| -------------------- | ----------------------------------------------------------------------------- |
| `automine` (default) | Contract and portal behavior. One L2 block for each tx, and synthetic proofs. |
| `pipelined`          | The production sequencer on real slots. Nothing proves.                       |
| `prover`             | Real epoch proofs and prover claims. The first portal starts the prover node. |

## Domain fixtures

A domain fixture takes a root and gives handles: a `RollupRoot`, or a `RollupSetup` when it needs the upstream node. It does not extend `RollupSetup`, so one test can use a portal and a frozen portal together. A fixture that starts a process or a server has a `stop()` or `teardown()` method.

| Folder    | Modules                                                                                                                                                                                                                                                                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rollup/` | `rollup_setup.ts` (the root), `passkey_accounts.ts` (genesis-funded passkey accounts), `make_rollup_non_canonical.ts`                                                                                                                                                                                                                                                    |
| `portal/` | `portal.ts` (portal operations and balances), `portal_factory.ts` (portal deployment), `authorized_deposit.ts` (a portal that takes authorized deposits, with its `DepositAuth` and a `TestDepositor`, and the deposit through the `TestDepositor`), `frozen_portal.ts` (a frozen portal with one item of each refund kind), `self_executor.ts` (the recipient as its own executor), `prover_claims.ts`, `refund_gas.ts`, `proof_validation.ts` |
| `l1/`     | `l1.ts` (the L1 RPC URL)                                                                                                                                                                                                                                                                                                                                                 |
| `tee/`    | `gen_test_attestation.ts` (test Nitro certificate chains and attestations, also a CLI), `deploy_test_cert_manager.ts`, `local_enclave.ts`, `register_tee_signer.ts`                                                                                                                                                                                                      |
| `bench/`  | `instrumented_node_client.ts` (node RPC counters for the benchmark)                                                                                                                                                                                                                                                                                                      |
| root      | `aztec_node_rpc.ts`, `l1_fee_env.ts` (the jest setup file)                                                                                                                                                                                                                                                                                                               |

## Executors

The Portal pays a withdrawal or a refund to an executor contract and then calls it. Executors are not part of the bridges, so the suites use none. The L1 recipient of a withdrawal or a refund is its own executor: `self_executor.ts` puts a STOP at the recipient's address, so the Portal pays the recipient and its call to the recipient succeeds. A test that reads the recipient's balance reads what the Portal paid. A caller with its own executor passes the executor call to the withdrawal or the refund, and the relayer payload to the finalization.

## Rules

1. **Select the mode first.** Use the mode that the behavior under test needs, and not a slower one.
2. **Build fixtures on the root.** Put a fixture in the folder of its domain. It takes a `RollupRoot` when that is enough, and gives handles.
3. **Keep knobs standalone.** A knob, for example an L1 gas setting, is a function in one module for its concern. A new scenario adds a row. It does not change a fixture.
4. **Add a helper only with a caller.** This applies to helpers, options and parameters. A specialized call stays in the test, for example a snapshot read.
5. **Add scenarios as rows.** Use `it.each` rows on one fixture. The rows run in order, and each row measures its own balance changes.
6. **Register each suite file in CI.** A new `*.test.ts` file needs an entry in the matrix of `.github/workflows/ci-e2e.yml` and in `REQUIRED` of `.github/workflows/ci-required.yml`. The Ratchet step checks that the files and the two lists agree.
7. **Size the shards.** Each suite file is one CI shard, and it starts its own rollup (about 19 s).
   - If a shard is almost as long as the slowest shard, split it. Put the body in `<suite>/suite.ts` and add thin shard files.
   - If small files repeat one setup, fold them into one matrix file.
