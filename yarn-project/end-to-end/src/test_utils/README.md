# e2e test harness

This directory holds the harness that the e2e suites use. It has one topology root, domain fixtures that you build on that root, and standalone knobs. Use this page to find where a helper goes and how to add a scenario.

## Topology root

`RollupSetup` (`rollup/rollup_setup.ts`) is the only topology root. It starts anvil, deploys the L1 contracts, starts the Aztec node, and funds the test accounts. It also controls the chain: it adds L2 blocks, makes Inbox messages consumable, and proves epochs.

A suite selects a mode first:

| Mode                 | Use it for                                                                       |
| -------------------- | -------------------------------------------------------------------------------- |
| `automine` (default) | Contract and portal behavior. One L2 block for each tx, and synthetic proofs.    |
| `pipelined`          | Relayer timing. The production sequencer runs on real slots, and nothing proves. |
| `prover`             | Real epoch proofs and prover claims. The first portal starts the prover node.    |

## Domain fixtures

A domain fixture takes a `RollupSetup` and gives handles. It does not extend `RollupSetup`, so one test can use a portal, a frozen portal and a relayer together. A fixture that starts a process or a server has a `stop()` or `teardown()` method.

| Folder                 | Modules                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rollup/`              | `rollup_setup.ts` (the root), `passkey_accounts.ts` (genesis-funded passkey accounts)                                                                                                                                                                                                                                                                                                                                     |
| `portal/`              | `portal.ts` (portal operations and balances), `portal_factory.ts` (portal deployment), `frozen_portal.ts` (a frozen portal with one item of each refund kind), `prover_claims.ts`, `refund_gas.ts`, `proof_validation.ts`                                                                                                                                                                                                 |
| `l1/`                  | `l1.ts` (L1 keys, deploys and waits), `chain.ts` (anvil with no rollup), `smart_account.ts` (passkey accounts and UserOp signatures), `gas.ts` (the L1 gas knobs: the next base fee, a base fee held on each block, and the ETH/USD price), `relayer_transaction.ts` (reads a relayer transaction), `price_feed_stub.ts`, `entry_point.ts`                                                                                |
| `tee/`                 | `gen_test_attestation.ts` (test Nitro certificate chains and attestations, also a CLI), `deploy_test_cert_manager.ts`, `register_tee_signer.ts`                                                                                                                                                                                                                                                                           |
| `resolver/`            | `name_resolution.ts` (the resolver stack and its operator)                                                                                                                                                                                                                                                                                                                                                                |
| `deposit/`             | `deposit_l1.ts` (a portal with its deposit path, and SIPA helpers)                                                                                                                                                                                                                                                                                                                                                        |
| `migration/`           | `metadata_migration.ts` (two rollups on one anvil for the metadata migration suites)                                                                                                                                                                                                                                                                                                                                      |
| `inter_rollup/`        | The destination side of the inter-rollup migration tests (`inter_rollup.migration.ts`): `source_process.ts` (a source runner from its pinned artifact, or the current code's runner staged from the checkout for the current-code source), `cutover.ts` (the shared Registry switch and the portal reads), `destinations.ts` (the destination portal for each underlying), `migration_step.ts` (named steps for failures) |
| `../migration_runner/` | The current code's source runner, which the current-code source and the migration tests of every later release run as a source                                                                                                                                                                                                                                                                                            |
| `bench/`               | `instrumented_node_client.ts` (node RPC counters for the benchmark)                                                                                                                                                                                                                                                                                                                                                       |
| root                   | `relayer_harness.ts`, `aztec_node_rpc.ts`, `deposit_periphery.ts` (the relayer harness), `withdrawal_relayer.ts` (a production relayer that finalizes the withdrawals of one portal), `gas_ladder.ts` (the gas ladder), `l1_fee_env.ts` (the jest setup file), `fixtures/`                                                                                                                                                |

## Gas scenarios

Every relayer suite runs at the production profit floor, with one exception. A record update by user operation pays the relayer nothing, so its scenarios run a relayer with `allowUnprofitable`, as on mainnet: `e2e_record_update` and the record step of the `frozen-notes-direct-record` row of `inter_rollup.migration.ts`. All other scenarios keep the floor. There are two kinds of relayer suite:

- An **economics suite** sits near the floor and asserts what the relayer is paid against what its gas costs:
  - `e2e_relayer_floor` checks the relayer's floor, which is the same code for every L1 operation. It executes an operation only when the payout covers its floor, defers a short one without charging an attempt, and executes it when the condition comes back down.
  - `e2e_withdrawal_subsidy` checks what the withdrawal subsidy pays: the subsidy comes on top of the tip, and it pays for no more gas than the relayer transaction used.
- A **functional suite** checks a flow, such as a deposit or a registration. The floor is on, but it does not decide the result, and the suite asserts no payout against gas. The suite clears the floor in one of two ways:
  - With `FLOOR_CLEARING_ETH_USD` (`l1/gas.ts`): `e2e_deposit_l1_operation_relayer`, `e2e_registration_relayer_submission` and `e2e_fpc_funding`. The suite keeps the production fees and sets the ETH/USD feed to this price before the relayer quotes. At this price every production payout clears the floor by a wide margin. In these suites, only the relayer and the Oxide subsidies read the feed, so the sequencer and the prover see no change. `SwapEscrow` and `FPCFunderDAI` also read the feed for their swap min-out, so a suite that runs them keeps a real price.
  - With a large tip or reward at the 2,000 USD/ETH stub price: `e2e_withdrawal_l1_operation_relayer/*`, `e2e_swap_on_withdraw` and `e2e_l1_operation_relayer_submission`.

`l1/relayer_transaction.ts` reads a relayer transaction: its fees, the payout, the subsidy's share and the floor that the executor enforced, which is the relayer's gas to cover at the gas price of the transaction. `expectRelayerTransactionPaysItsGas` checks that the payout covers both the floor and the gas.

In `e2e_relayer_floor`, each row sets a base fee and an ETH/USD price with the knobs of `l1/gas.ts`, and states what the relayer does: it finalizes the withdrawal, defers it, or defers it and then finalizes it when the condition comes back down.

- To add a gas condition, add a row. Set the condition while the withdrawal is still unproven, because the relayer cannot quote it before the proof.
- To add a knob, put it in `l1/gas.ts` together with its first caller.

The gas ladder (`gas_ladder.ts`) states the rule for users: with a sufficient subsidy (a funded pot whose cap does not bind), a profitable relayer executes the user's operation under every rung's L1 condition. The suites run every kind of operation that a subsidy pays for:

- `e2e_withdrawal_subsidy`: withdrawals, paid by the withdrawal subsidy.
- `e2e_deposit_subsidy/sweeps`: a plain deposit's first sweep and its resweep, and a registration, all paid by the deposit subsidy, with the v6-prod subsidy config and the production fees of the DAI forwarding table row. It runs one rung for each flow, because the subsidy check tests each flow at its target corner, and its quote property tests sample lower gas and ETH prices. It also runs the funding recovery case once, on a first sweep at the 5 gwei rung.

Each kind of operation is a `LadderFlow`: how to prepare one operation, the user's share of the payout, and the bound of its subsidy. `executeAtRung` runs one operation at one rung. Every relayer transaction shows the rule's two sides:

- **Liveness:** the relayer executes the operation, and the payout covers both the floor that the executor enforced and the gas that the relayer transaction used. The payout is the user's share plus the subsidy's share, and the subsidy pays a share unless the rung is below its range.
- **No overpay:** the subsidy pays no more than its pricing allows. The withdrawal subsidy pays for no more gas than the relayer transaction used. The deposit subsidy pays at most the gas cost of the relayer transaction plus its profit, which is at most the sweep fee, less the sweep fee.

The relayer decides on the subsidy in two more cases, each at one condition. The withdrawal ladder runs both, red (`it.failing`) until its subsidy meters the withdrawal. The deposit suite runs the funding recovery case, and each of its sweeps asserts the condition of the subsidy case:

- **The subsidy case:** the user's tip or fee is below the relayer's floor, and the subsidy lifts the payout over it. The case asserts that the user's share is below the `minPayout` the relayer sent, so the relayer executed the operation only because the payout it quoted counted the subsidy.
- **The funding recovery case** (`executeAfterRefill`): with an empty pot the relayer defers the operation, spends no attempt and sends no transaction. Once the pot is funded again, the relayer executes the operation. The base fee and the price stay the same throughout.

Each sweep runs at the highest rung at which its gas row in `gas.json` is live with the v6-prod config, and checks the row against its receipt. The deposit resweep runs at the corner rung (`CORNER_RUNG` in `e2e_deposit_subsidy/sweeps.test.ts`), the target corner of the subsidy check (`l1-contracts/subsidy-check/`): a 5 gwei base fee and ETH at $5,000. With the v6-prod DAI config, the first sweep is not live at the corner (OX-2405), so it runs at the 5 gwei rung. The registration is not live at 1 gwei (OX-2320, OX-2405), so it runs at 0.5 gwei. Both rungs use the ladder's ETH price. Below the corner, the check shows that the sweep is within its row and live, not that the row is live at the target. The check is: the `gasToCover` that the relayer sent is at most `coverGas`, the payout is at least what the executor requires plus 1 token-wei, and the gas that the subsidy did not price is at most `unpricedGas`.

The deposit subsidy pays nothing for a credit below `minCreditedAmount`. A binding cap pays the cap, and a short pot pays its balance. Its forge tests pin these limits.

- The ETH/USD price is the gate between rungs. Only the relayer and the Oxide subsidies read the feed, so the sequencer and the prover see no change. A rung runs at its own ETH/USD price, or at `LADDER_ETH_USD` when it sets none.
- The base fee is chain-wide, as on mainnet. `holdL1BaseFee` pins it on each block while the sequencer and the prover keep sending.
- Tips start quiet. The relayer bids anvil's `eth_maxPriorityFeePerGas`, which is the lowest tip paid in the latest block and 1 gwei when it pays none (`QUIET_PRIORITY_FEE_PER_GAS`), capped at `MAX_PRIORITY_FEE_WEI` (0.1 gwei, `RELAYER_QUIET_PRIORITY_FEE_PER_GAS`). The check of each relayer transaction asserts that the relayer bid the capped tip. The Aztec L1 deploy pays tips of about 50 gwei, so a ladder whose own deploys do not bring the tips down mines blocks with no tips first (`setNextL1BaseFee` with `mine`). Do this only in a suite that is not pipelined.
- USDC and USDT deposits swap only on mainnet (chain id 1), so the ladders do not cover them.
- Each withdrawal of the ladder has one shape, so its gas does not depend on the order of the rungs. The stablecoin withdrawal executor takes a withdrawal fee, as in production. The relayer and the fee beneficiary already hold the token. The withdrawal is the only message that its Outbox epoch consumes, because a later message of an epoch writes a used word of the epoch's bitmap and costs about 17k gas less.
- To add a rung, add it to `GAS_LADDER`. Every flow that runs the whole ladder runs it. To add a kind of operation, add a `LadderFlow`.

## Rules

1. **Select the mode first.** Use the mode that the behavior under test needs, and not a slower one.
2. **Build fixtures on the root.** Put a fixture in the folder of its domain. It takes a `RollupSetup` and gives handles.
3. **Keep knobs standalone.** A knob, for example an L1 gas setting, is a function in one module for its concern. A new scenario adds a row. It does not change a fixture.
4. **Add a helper only with a caller.** This applies to helpers, options and parameters. A specialized call stays in the test, for example a snapshot read or a custom resolver.
5. **Add scenarios as rows.** Use `it.each` rows on one fixture. The rows run in order, and each row measures its own balance changes.
6. **Register each suite file in CI.** A new `*.test.ts` file needs an entry in the matrix of `.github/workflows/ci-e2e.yml` and in `REQUIRED` of `.github/workflows/ci-required.yml`. The Ratchet step checks that the files and the two lists agree.
7. **Size the shards.** Each suite file is one CI shard, and it starts its own rollup (about 19 s).
   - If a shard is almost as long as the slowest shard, split it. Put the body in `<suite>/suite.ts` and add thin shard files, as `e2e_withdrawal_l1_operation_relayer/` does.
   - If small files repeat one setup, fold them into one matrix file.
