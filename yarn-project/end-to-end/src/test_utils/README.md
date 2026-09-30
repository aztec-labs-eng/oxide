# e2e test harness

This directory holds the harness that the e2e suites use. It has one topology root, domain fixtures that you build on that root, and standalone knobs. Use this page to find where a helper goes and how to add a scenario.

## Topology root

`RollupSetup` (`rollup/rollup_setup.ts`) is the only topology root. It starts anvil, deploys the L1 contracts, starts the Aztec node, and funds the test accounts. It also controls the chain: it adds L2 blocks, makes Inbox messages consumable, and proves epochs.

A suite selects a mode first:

| Mode | Use it for |
|---|---|
| `automine` (default) | Contract and portal behavior. One L2 block for each tx, and synthetic proofs. |
| `pipelined` | Relayer timing. The production sequencer runs on real slots, and nothing proves. |
| `prover` | Real epoch proofs and prover claims. The first portal starts the prover node. |

## Domain fixtures

A domain fixture takes a `RollupSetup` and gives handles. It does not extend `RollupSetup`, so one test can use a portal, a frozen portal and a relayer together. A fixture that starts a process or a server has a `stop()` or `teardown()` method.

| Folder | Modules |
|---|---|
| `rollup/` | `rollup_setup.ts` (the root), `passkey_accounts.ts` (genesis-funded passkey accounts), `inbox.ts` (Inbox checkpoints and sibling paths) |
| `portal/` | `portal.ts` (portal operations and balances), `portal_factory.ts` (portal deployment), `frozen_portal.ts` (a frozen portal with one item of each refund kind), `prover_claims.ts`, `refund_gas.ts`, `proof_validation.ts` |
| `l1/` | `l1.ts` (L1 keys, deploys and waits), `chain.ts` (anvil with no rollup), `smart_account.ts` (passkey accounts and UserOp signatures), `gas.ts` (the L1 gas knobs: the next base fee and the ETH/USD price), `price_feed_stub.ts`, `entry_point.ts` |
| `tee/` | `gen_test_attestation.ts` (test Nitro certificate chains and attestations, also a CLI), `deploy_test_cert_manager.ts`, `register_tee_signer.ts` |
| `resolver/` | `name_resolution.ts` (the resolver stack and its operator) |
| `migration/` | `metadata_migration.ts` (two rollups on one anvil for the metadata migration suites) |
| `bench/` | `instrumented_node_client.ts` (node RPC counters for the benchmark) |
| root | `relayer_harness.ts`, `aztec_node_rpc.ts`, `deposit_periphery.ts` (the relayer harness), `withdrawal_relayer.ts` (a production relayer that settles the withdrawals of one portal), `l1_fee_env.ts` (the jest setup file), `fixtures/` |

## Gas scenarios

Every relayer suite runs at the production profit floor. `allowUnprofitable` is tested only by the relayer's unit tests. A functional suite keeps the production fees and sets the ETH/USD feed to `FLOOR_CLEARING_ETH_USD` (`l1/gas.ts`) before the relayer quotes. At that price every production payout clears the floor by a wide margin, at the base fees that the suites' deploys leave. Only the relayer and the Oxide subsidies read the feed, so the sequencer and the prover see no change.

`e2e_withdrawal_relayer_economics` runs the production relayer under different L1 conditions. Each row sets a base fee and an ETH/USD price with the knobs of `l1/gas.ts`, and states what the relayer does: it settles the withdrawal, defers it, or defers it and then settles it when the condition comes back down.

- To add a gas condition, add a row. Set the condition while the withdrawal is still unproven, because the relayer cannot quote it before the proof.
- To add a knob, put it in `l1/gas.ts` together with its first caller.

## Rules

1. **Select the mode first.** Use the mode that the behavior under test needs, and not a slower one.
2. **Build fixtures on the root.** Put a fixture in the folder of its domain. It takes a `RollupSetup` and gives handles.
3. **Keep knobs standalone.** A knob, for example an L1 gas setting, is a function in one module for its concern. A new scenario adds a row. It does not change a fixture.
4. **Add a helper only with a caller.** This applies to helpers, options and parameters. A specialized call stays in the test, for example a snapshot read or a custom resolver.
5. **Add scenarios as rows.** Use `it.each` rows on one fixture. The rows run in order, and each row measures its own balance changes.
6. **Register each suite file in CI.** A new `*.test.ts` file needs an entry in the matrix of `.github/workflows/ci-e2e.yml` and in `REQUIRED` of `.github/workflows/ci-required.yml`. The Ratchet step checks that the files and the two lists agree.
7. **Size the shards.** Each suite file is one CI shard, and it starts its own rollup (about 19 s).
   - If a shard is almost as long as the slowest shard, split it. Put the body in `<suite>/suite.ts` and add thin shard files, as `e2e_update_metadata_sipa/` does.
   - If small files repeat one setup, fold them into one matrix file.
