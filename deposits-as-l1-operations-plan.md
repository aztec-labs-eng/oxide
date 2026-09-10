# Plan: deposits as L1 operations (relayer deposit-mode purge)

Status: proposal, not started. Author: Claude session for benesjan, 2026-09-08.

## Goal

Remove the notion of a SIPA from the relayer. The resolver service broadcasts each funded SIPA as an ordinary L1 operation: a target, a payout token, and calldata. The relayer's existing `l1-operations` mode discovers it, simulates it through `OperationExecutor`, screens what the simulation moves, checks that the payout covers the cost, and submits it. Everything that exists only to serve the old flow is deleted: the relayer deposit package, its state tables, CLI flags, telemetry, alarms, dashboards, the L2 intent-payload broadcast, its constants, codecs, tests, and docs.

No L1 contract changes. The calldata the resolver broadcasts is the bundle the relayer builds today, moved to the broadcaster side.

## Today versus target

Today, the resolver calls `SIPABroadcaster.broadcast_sipa` with the SIPA metadata and an opaque `(intentData, proofs)` payload. The relayer syncs `SIPABroadcast` logs, decodes the payload, predicts the SIPA address, watches L1 transfers into it, screens the SIPA, its recovery address, and its funders against the OFAC list and the Predicate policy, picks the funded token and the subsidy manager, and submits a Multicall3 `aggregate3([deploySIPA, sweep])` bundle with itself as relayer. It keeps every SIPA it has seen and re-sweeps top-ups forever. L1 operations, by contrast, are not screened at all today: the relayer quotes and submits whatever was broadcast.

Target: the resolver still creates the recipient's `SIPANote`, but hands relayers `(target, payoutToken, calldata)` where the calldata already names `OperationExecutor` as the sweep's relayer. The relayer discovers it through the `L1Operation` log, simulates `OperationExecutor.execute` once, screens every party the simulated transfers touch and the funders of every address the operation drains, quotes the payout from the same simulation, and submits with a break-even `minPayout`. It never decodes the calldata.

```
sender ──DAI──▶ SIPA (counterfactual)
                  │ resolver watches Transfer, screens OFAC, reads balance, checks code
                  ▼
resolver ──L2 tx──▶ SIPABroadcaster.broadcast_sipa(note args, target, payoutToken, calldata)
                  │ L1Operation log + public call args (short-lived DA)
                  ▼
relayer ──simulate──▶ OperationExecutor.execute(target, calldata, payoutToken, 0)
                  │ transfers out of the simulation → sanctions screen; return value → payout quote
                  ▼
relayer ──L1 tx──▶ OperationExecutor.execute(target, calldata, payoutToken, minPayout)
                     │
                     ├▶ undeployed: target = Multicall3, aggregate3([SIPAFactory.deploySIPA(args), SIPA.sweep(...)])
                     └▶ deployed:   target = SIPA,       sweep(token, relayer = OperationExecutor, subsidyManager, intentData, proofs)
                                        └▶ Pool.relayedDeposit → portal; fee + subsidy → OperationExecutor → relayer EOA
```

## Design

### L1: no contract changes

- `OperationExecutor.execute` calls `target` with the calldata and forwards its whole `payoutToken` balance to `msg.sender`. The sweep pays the fee and the subsidy to the `relayer` argument, so the broadcast calldata sets `relayer = OperationExecutor`. Every relayer quotes through the executor the deployment env manifest publishes, so that is the one address the resolver names.
- Undeployed SIPA: `target = Multicall3` (canonical address, `MULTI_CALL_3_ADDRESS` from `@aztec/ethereum/contracts`), calldata `aggregate3([{SIPAFactory, deploySIPA(args)}, {sipa, sweep(...)}])`, both sub-calls with `allowFailure = false`. Deployed SIPA (a resweepable top-up): `target = sipa`, calldata `sweep(...)`, because a second `deploySIPA` reverts on the create2 collision. The resolver checks `eth_getCode` at broadcast time, exactly as `buildSweepCall` in the relayer does now.
- `SIPAFactory`, `SIPABase`, `DepositSIPA`, `Pool`, `OperationExecutor` do not change. No redeploy of the env L1 stack.

### Gas constant: no change

`CHEAPEST_SIPA_SWEEP_GAS` prices every subsidy in `DepositSubsidyManager` off the cheapest achievable sweep, which is a direct warm `sweep` call. That path still exists (a self-relayer), so the constant stays. Relaying through the executor costs more (one `balanceOf`, one extra ERC20 transfer), which only narrows the relayer's margin. The only e2e drift guard for the constant lives in the deleted deposit e2e test; the new deposit e2e test keeps a direct warm-sweep measurement, or the guard moves to `Pool.depositSweepGas.t.sol`.

### L2: `SIPABroadcaster`

- `broadcast_sipa` keeps its name and its purpose (tell the recipient, hand relayers the work) but changes its arguments to `(recipient, shared_secret_salt, resweepable, intent_hash_hi, intent_hash_lo, target, payout_token, l1_calldata_bytes_len, l1_calldata: [Field; L1_OPERATION_CALLDATA_FIELDS_2K])`. It inserts the `SIPANote` and calls the existing `enqueue_l1_operation`, so relayers see a plain `L1Operation` log.
- Delete the `SIPABroadcast` event, `sipa_broadcast_event()`, `src/sipa_broadcast.nr` and its layout test, and the `SIPA_INTENT_BROADCAST_METADATA_FIELDS` and `SIPA_INTENT_PAYLOAD_FIELDS` constants.
- Add two small tiers, `broadcast_l1_operation_2k` (67 fields, 2 077 bytes) and `broadcast_l1_operation_4k` (133 fields). A deploy-and-sweep bundle is about 900 bytes of calldata and a bare sweep about 300. The smallest existing tier is 16 KiB (529 fields), which would multiply the resolver's proving work for nothing. The 4k tier is for a registration intent (record plus three signatures inside the same bundle). Adding tiers later means a new L2 contract address, so add both now.
- `SIPANote` does not change. The TS reader only uses `shared_secret_salt` and `resweepable`; the intent-hash limbs stay because this plan does not touch recipient discovery.
- The L2 contract changes, so it is a new deployment at a new address. Notes in the old contract stay there. Stage only; see "Rollout".

### Resolver service

- `SipaBroadcaster.broadcast(record, token)` builds the L1 operation instead of the intent payload, through a pure helper `buildDepositSweepOperation({ sipa, deployed, sipaFactory, deployArgs, sweepArgs })` returning `{ target, payoutToken, calldata }`. The helper is `buildSweepCall` plus `encodeAggregate3` from the relayer, moved to `@oxide/l1-contracts` next to `encodeDeploySIPA` and `encodeSweep`.
- Sweep arguments: `token` = the funded token, `relayer` = the operation executor, `subsidyManager` = resolver config, `intentData = encodeDepositIntentData(recipientCommitment)`, `proofs` empty.
- Payout token rule: the pool pays the fee and the subsidy in the token it credits, which is `sentToken` when `Pool.$portalFor(sentToken)` is set and DAI otherwise. Read this once per configured deposit token at startup. A wrong payout token makes the executor see a zero balance and the relayer never executes, so this rule gets a unit test and an e2e assertion.
- Token choice: the transfer index says a SIPA is funded but not in which token. At broadcast time read `balanceOf(sipa)` for every configured deposit token and broadcast one operation per token with a balance. The first funded token rides `broadcast_sipa` (note plus operation), any further token rides `broadcast_l1_operation_2k` in the same batch call.
- New config: `OXIDE_RESOLVER_OPERATION_EXECUTOR` and `OXIDE_RESOLVER_DEPOSIT_SUBSIDY_MANAGER`, both already published in the deployment env manifest (`operationExecutor`, `depositSubsidyManager`). The relayer used to choose the subsidy manager; now the broadcaster does. A relayer only ever quotes the result, so a wrong choice costs the resolver an unexecuted broadcast, not funds.
- Top-ups: today the relayer re-sweeps a resweepable SIPA whenever it is funded again, forever. After the purge the resolver owns this. Keep a broadcast record alive for the transfer retention window (7 days) instead of pruning it when the broadcast finalizes, record the block of the last broadcast, and when the transfer index shows a transfer into that SIPA after that block, broadcast an operation-only `broadcast_l1_operation_2k` (no new note) with the sweep-only calldata. Beyond the window a top-up is only reachable through the recovery kit or a manual sweep, which the design doc already states for unbroadcast SIPAs. Store changes: LMDB and Postgres (migration) gain `lastBroadcastBlock`, and `TransferEventStore` gains a variant of `findRecipients` with a block floor.
- The resolver's OFAC screen, funder index, and `UnscreenableSipaError` path stay as they are. The resolver remains the gate that decides what gets broadcast at all; the relayer's screen below is the independent second gate, as today.
- Move `extractL1Operations` and `computeL1OperationId` from the relayer into `@oxide/oxide-lib/l1_operation_calldata.ts`, next to the encoder, so the resolver e2e test and the ops script stop importing from the relayer package.

### Relayer screening: every L1 operation, by simulation

The relayer must not put a sanctioned flow on chain no matter who broadcast it, and it must do so without knowing what a SIPA is. The only SIPA-blind source of truth is what the operation does when executed, so the screen runs on the simulation the submitter already performs.

- Simulation: replace the `eth_call` quote with `eth_simulateV1` (viem 2.38 `simulateCalls`, `traceTransfers: true`) of `OperationExecutor.execute(target, calldata, payoutToken, 0)`. The return value is still the payout; the logs give every ERC20 `Transfer` and every ETH transfer the operation performs. Fallback for a provider without `eth_simulateV1`: `debug_traceCall` with `callTracer` and `withLog`. Both work on anvil 1.4.1 (verified), so the e2e runs the real path. The capability is checked at startup when screening is on, so a relayer never runs unscreened by accident.
- Parties: every `from` and `to` of a transfer in the simulation, minus the executor, the relayer EOA, and the protocol contracts the manifest publishes (current and historical: portal, pool, subsidy managers, fee store, SIPA factory, operation executor, registries). Those exemptions exist so that a refund out of a frozen portal is not treated as "drain of an address funded by every depositor ever".
- Direct screen: every remaining party against the SDN list; when Predicate is configured, every remaining party against the policy (one cached call per address). A deposit sweep's only non-exempt party is the SIPA itself, so this is today's SIPA-address screen without the name.
- Source-of-funds screen: for every non-exempt address `X` the operation debits in token `T` (a `Transfer(T, X, *)` in the simulation), scan `Transfer(T, *, X)` over `--funder-lookback-blocks` below the operation's discovery L1 block, keep the funder set and a screened-through cursor per `(X, T)`, and screen every funder against the SDN list. This is `scanFundersInRange` and the funder screener as they are today, keyed by "what the simulation drains" instead of "the known SIPA", and filtered to the token actually moved instead of a configured token list. No funder inside the window means the sweep would move tokens nobody screened: defer as `unscreenable`, exactly as today.
- Verdicts: a hit sets a new terminal status `blocked` on the operation (never executed, never reopened by a rebroadcast). A screening error defers with reason `screening_error`. The outcome, defer reasons, SDN-age gauge, and alarms keep their current names with `l1_operation` in place of `sweep`.
- What the relayer no longer screens: the SIPA's recovery address. It never appears in the sweep, and it is a fresh stealth address the resolver still screens. Everything else the deposit screen covers today is covered.
- Bonus: refunds, swap escrows, and any future operation get the same screen. Today they get none.

### Relayer: other changes

The `l1-operations` mode already does discovery, quoting, break-even `minPayout`, retries, and Protect submission. Two more changes make it carry deposits, neither of which mentions SIPAs:

1. Rebroadcast reopens a terminal row. `upsertPendingL1Operation` is `ON CONFLICT DO NOTHING`, so a top-up rebroadcast with identical calldata is ignored after the first execution. Change the upsert so that a conflict with an `executed` or `dropped` row whose `l2BlockNumber` is older than the new broadcast resets the row to `pending` with `attempts = 0` and the new L2 tx. `blocked` rows stay blocked. A rebroadcast means "please retry"; spam stays bounded by the retry budget per rebroadcast and by the broadcaster's fee juice.
2. `--allow-unprofitable` semantics. See decision 1.

Optional hardening in the same change: scale `minPayout` by the payout token's decimals instead of assuming 18 (the submitter's TODO), and add the operation `target` as an attribute on the L1-operation outcome metric so dashboards can still tell deposits apart.

### Removed relayer behavior and what replaces it

| Removed | Replacement |
|---|---|
| SIPA-keyed OFAC and Predicate screen (SIPA, recovery address, funders) | Simulation-keyed screen on every L1 operation: transfer parties and funders of drained addresses. Recovery address no longer screened by the relayer. |
| Relayer picks the funded token | Resolver reads balances at broadcast time, one operation per token. |
| Relayer picks the subsidy manager and names itself as relayer | Resolver config; the executor is the named relayer. |
| Resolver scope and allowlist | None. A relayer executes any profitable, clean broadcast, which is already the L1-operation trust model. |
| Known-SIPA set, daily balance revalidation, L1 transfer discovery, deployed-or-not check | Resolver rebroadcast within the retention window; the resolver checks code at broadcast time. |
| Fee-floor defer until a top-up | The quote reverts, the retry budget drops the row, a top-up rebroadcast reopens it. |
| `SipaSweep` priority tier in the submission batcher | Flat ranking: retries first, everything else after. |
| Deposit sweep metrics, tip metering, sweep backlog | L1-operation metrics. Deposit tips stop being metered until GK-894 lands. |
| Multicall3 dependency | Gone from the relayer. Multicall3 encoding moves to the resolver side. |

## Decisions that need a call

Each item has a recommendation. The plan proceeds on the recommendation unless told otherwise.

1. `--allow-unprofitable` for L1 operations. `engineering-design-docs/l1_operations.md` (#592, 2026-08-31) says the flag pins `minPayout` to zero for L1 operations. The code (#418, 2026-08-28, OX-905) says it never does. Deposits on stage and in e2e pay a few base units of fee, so without a zero floor nothing sweeps in a test environment. Recommendation: make the code match the doc. The flag is an explicit operator opt-in that already zeroes the floor for withdrawals, mainnet runs without it, and the stage deploy sets it on purpose. Remove the contradicting comment in the submitter and the CLI help text.
2. Top-up rebroadcast. Recommendation: build it in this change, because the old flow had it and a saved payment address that gets paid twice is a normal sender behavior.
3. Existing relayer SQLite databases. There is no schema version; the deleted tables would stay as orphans. Recommendation: `migrate()` runs `DROP TABLE IF EXISTS` for `known_sipas`, `sipa_funders`, `pending_sipa_sweeps`, `sipa_sweep_triggers`, `blocked_sipas`, deletes the `sipaBroadcaster` and `l1TransferDiscovery` cursor rows, and drops the `block_hash` cursor column and the `registry` deployment row.
4. Screening mandatory or optional. The SDN screen has no external dependency (the list is a public download the relayer already fetches), so it can be always on for the `l1-operations` mode. Predicate stays optional as today. Recommendation: SDN screen always on; a read RPC without `eth_simulateV1` or `debug_traceCall` fails startup with a clear message.
5. Manifest field `accountMetadataRegistry`. Only the deposit relayer read it. Recommendation: keep publishing it (wallets and external tools resolve through it), the relayer just stops requiring it. `sipaFactory`, `depositSubsidyManager`, `operationExecutor` stay because `l1-observer` reads the first two, the resolver now needs the last two, and the relayer's exemption list uses all of them.
6. `field_bytes.ts` in `oxide-lib`. Deleting `intent_payload.ts` orphans it, while `l1_operation_calldata.ts` re-implements the same packing inline. Recommendation: move the L1-operation packing onto `field_bytes.ts` and delete the inline loops rather than deleting the module.

## Work breakdown

The phases are ordered so that each one builds and tests on its own. Phases 1 and 2 can be one stacked PR chain; phase 3 onwards is the purge and can land once phase 2 is merged. The screening rewrite (phase 3, "change" list) lands before the deposit screen is deleted, so there is no window in which deposits are unscreened by the relayer.

### Phase 1: Noir, generated constants, shared TS

- `noir-projects/oxide_lib/src/constants.nr`: add `L1_OPERATION_CALLDATA_FIELDS_2K = 67` and `L1_OPERATION_CALLDATA_FIELDS_4K = 133`; delete `SIPA_INTENT_BROADCAST_METADATA_FIELDS` and `SIPA_INTENT_PAYLOAD_FIELDS`. Run `yarn-project/oxide-lib/scripts/gen_constants.mjs` (regenerates `oxide_constants.gen.ts` and `l1-contracts/src/generated/OxideConstants.gen.sol`; the Solidity side loses two unused constants, nothing else).
- `noir-projects/sipa_broadcaster_contract/src/main.nr`: new `broadcast_sipa` signature; add the 2k and 4k tiers; delete `SIPABroadcast`, `sipa_broadcast_event`, the `sipa_broadcast` module. Delete `src/sipa_broadcast.nr`.
- `yarn-project/oxide-lib/src/l1_operation_calldata.ts`: add the two tiers to `L1_OPERATION_BROADCAST_TIERS`; move `extractL1Operations`, `l1OperationEventSelector`, `computeL1OperationId` here from `oxide-relayer/src/l1_operations/l1_operation_broadcast.ts`; pack through `field_bytes.ts` (decision 6). Update `l1_operation_calldata.test.ts`.
- Delete `yarn-project/oxide-lib/src/intent_payload.ts` and `intent_payload.test.ts`.
- `yarn-project/l1-contracts/src`: add `buildDepositSweepOperation` (the moved `buildSweepCall` plus `encodeAggregate3` and `isContractDeployed` from the relayer's `sweep_calldata.ts` and `multicall.ts`, with their tests), returning `{ target, payoutToken, calldata }` like `buildSwapOnWithdraw`.
- `yarn-project/oxide-client/src/broadcaster_calls.ts`: `broadcastL1Operation` picks the tier automatically, no API change. Add `broadcastSipa(broadcaster, noteArgs, operation)` that calls the new `broadcast_sipa`. `yarn-project/oxide-client/src/broadcaster.ts`: extend the `Satisfies` guard to the new method set.
- `yarn-project/scripts/src/ops/broadcast_l1_operation.ts` and `e2e_l1_operation_relayer_submission.test.ts`: use the shared `computeL1OperationId`.
- Regenerate `yarn-project/noir-contracts.js` (`yarn generate`).

### Phase 2: Resolver service

- `src/config.ts`: add `operationExecutor` and `depositSubsidyManager`; the payout-token map is derived from the pool at startup, not configured. Update `README.md` env table.
- `src/sipa_broadcaster.ts`: build the operation with `buildDepositSweepOperation`; `broadcast(record, token)` for the first broadcast, `rebroadcast(record, token)` for a top-up. Register the broadcaster through `registerSipaBroadcaster` from `oxide-client` instead of the open-coded copy.
- `src/sipa_watcher.ts`: balance reads over `config.depositTokens` and the code check before broadcasting; top-up detection and rebroadcast; keep records for the retention window; `#reconcileBroadcast` unchanged in shape.
- `src/resolver_store.ts`, `lmdb_resolver_store.ts`, `pg_resolver_store.ts` (migration), `resolver_store.test.ts`: `lastBroadcastBlock`, the retention lifecycle, and the docstrings that name `broadcast_sipa`.
- `yarn-project/watcher-lib/src/sqlite_transfer_event_store.ts`: `findRecipients` variant with a block floor, plus test.
- `src/resolver_telemetry.ts`: outcome names stay; reword descriptions. Add a `rebroadcast` outcome.
- `src/sipa_watcher.test.ts`: mock broadcaster signature, top-up cases, multi-token case, deployed-versus-undeployed calldata shape.
- Deploy plumbing for the new env vars: `deploy/deployment-env-services-stage.sh`, `yarn-project/scripts/src/lib/stage_services.ts`, `yarn-project/scripts/src/deploy/steps/resolver_cutover.ts`. No manifest schema change; both values are already published.

### Phase 3: Relayer (`yarn-project/oxide-relayer`)

Change first (the screen), then delete.

- New `src/l1_operations/operation_screening.ts` (replaces `src/deposits/sipa_screening.ts`): the simulation-keyed screen from the design section. Reuses `OfacSdnList`, `scanFundersInRange` (parameter renamed from `sipa` to `recipient`), and `PredicateScreener`. The exemption list comes from the manifest's current and historical public configs. Unit tests with a fake simulation result: clean sweep passes, listed SIPA blocks, listed funder blocks, no funder defers, portal refund is exempt, executor and relayer are exempt.
- `src/l1_operations/submitter.ts`: quote through `simulateCalls` (fallback `debug_traceCall`), run the screen on the result before the gas estimate, `blocked` status, `screening_error` and `unscreenable` defer reasons, decision 1, the decimals scaling, the `target` attribute. `submitter.test.ts`: the new branches.
- `src/state/types.ts` and `sqlite_store.ts`: add `blocked` to `L1_OPERATION_STATUSES`; add `discoveryL1Block` to `pending_l1_operations` (set by the syncer from the L1 head at discovery, the anchor for the funder lookback); new tables `screened_addresses(address, token, anchor_block, screened_through_block)` and `address_funders(address, token, funder)` replacing the SIPA-keyed `known_sipas.discoveryL1Block`, `screenedThroughL1Block`, and `sipa_funders`; the rebroadcast-reopens rule in `upsertPendingL1Operation`. Tests for each.
- `src/l1_operations/l1_operation_syncer.ts`: record `discoveryL1Block`; import the decoder from `oxide-lib`. `src/l1_operations/l1_operation_broadcast.ts`: becomes a re-export of the shared decoder or is deleted.
- `src/main.ts`: `OfacSdnList.start`, `observeSdnListAge`, and the screen wiring move from `startDepositRelayer` to `startL1OperationRelayer`. `readPortalTokenDecimals` gate becomes withdrawals-only.
- `src/relayer_telemetry.ts`: `sweepOutcome` and `observeSweepBacklog` go; `observeSdnListAge` stays; `l1OperationOutcome` gains `blocked`; drop the dead `txStuck` instrument and the `deposit_sweep`, `sipa_broadcaster`, `l1_transfer_discovery` type members.

Delete outright:

- `src/deposits/` (all 20 files, about 3 900 lines with tests) after moving `getL1PublicClient` and `l2NetworkName` out of `src/deposits/l1_utils.ts` into `src/l1_utils.ts`, `buildSweepCall`, `encodeAggregate3`, `isContractDeployed` to `@oxide/l1-contracts` (phase 1), and the screen to `operation_screening.ts` (above). `l1ChainIdToName` and `KNOWN_L1_NETWORKS` go.
- `src/index.ts`: the `deposits/deposit_relayer.js` export.
- `src/main.ts`: `startDepositRelayer`, the `deposits` branches in `assertSubsidyManagersPublished`, `relayerDeploymentFromConfig` (drop `registry`), `observeSweepBacklog`, the `depositSubmission` override in the historical supervisor.
- `src/cli/config.ts`: `'deposits'` in `RELAYER_MODES`, `RESOLVER_SCOPES`, `ResolverScope`, `DepositSubmissionConfig`, and the `RunConfig` and `CommanderRunOptions` fields `resolverScope`, `resolverAllowlist`, `depositPollIntervalMs`, `depositSubmission`, `rewardReceiver`, `minProfit`, `sweepRetryBackoffMs`, `depositBatchSize`. Keep `allowUnprofitable`, `predicate`, `sdnUrl`, `funderLookbackBlocks`, `logScanWindow`: they now configure the L1-operation screen (and withdrawals for the first two).
- `src/cli/options.ts`: env vars `OXIDE_RELAYER_RESOLVER_SCOPE`, `OXIDE_RELAYER_RESOLVER_ALLOWLIST`, `OXIDE_RELAYER_DEPOSIT_POLL_INTERVAL_MS`, `OXIDE_RELAYER_REWARD_RECEIVER`, `OXIDE_RELAYER_MIN_PROFIT`, `OXIDE_RELAYER_SWEEP_RETRY_BACKOFF_MS`, `OXIDE_RELAYER_DEPOSIT_BATCH_SIZE`; flags `--resolver-scope`, `--resolver-allowlist`, `--deposit-poll-interval-ms`, `--reward-receiver`, `--min-profit`, `--sweep-retry-backoff-ms`, `--deposit-batch-size`; `parseAddress`. Keep `--sdn-url`, `--funder-lookback-blocks`, `--log-scan-window`, `--predicate-*` with help text that names the L1-operation screen. `--modes` default becomes `withdrawals,l1-operations`. Reword `--allow-unprofitable` per decision 1.
- `src/cli/command.ts`: resolver scope parsing and the cross-field rule, `toDepositSubmissionConfig`, the deposit fields in the returned config. `src/cli/command.test.ts`: the matching cases.
- `src/state/types.ts`: `PENDING_SIPA_SWEEP_REASONS`, `SIPA_SWEEP_TRIGGER_SOURCES`, `KnownSIPA`, `PendingSIPASweep*`, `SIPASweepTrigger`, `L1LogCursor`, the `LogCursor` union, `LogCursorSources.sipaBroadcaster` and `.l1TransferDiscovery`, `RelayerDeployment.registry`, and the 22 SIPA methods on `StateStore` (`upsertL1Cursor` through `deleteSIPASweepTriggersFromBlock`).
- `src/state/sqlite_store.ts`: the matching method bodies, row mappers, `MAX_SIPA_CANDIDATES_PER_QUERY`, `addColumnIfMissing`, the five SIPA tables and their indexes in `migrate()`, the `block_hash` cursor column, the `registry` deployment entry; add the cleanup from decision 3. `sqlite_store.test.ts`: the SIPA, sweep, funder, blocked-SIPA, and L1-cursor cases. `test_fixtures.ts`: the `registry` field.
- `src/relayer_l1_submission_batcher.ts`: the `SipaSweep` rank; `relayer_l1_submission_batcher.test.ts` and `relayer_submission.anvil.test.ts`: the `SipaSweep` cases.
- `src/config/deployment_env_manifest.ts` and test: stop requiring `registry` and `accountMetadataRegistry` for any mode; `sipaFactory` and `depositSubsidyManager` stay parsed (exemption list); `SubsidyManagerField` narrows to `withdrawalSubsidyManager`.
- `README.md`: delete the Deposits section, the batcher priority prose, the "deposits do not need OperationExecutor" paragraph; renumber; describe deposits as L1 operations and the simulation screen, with a pointer to `l1_operations.md`.

`@oxide/watcher-lib` stays a dependency of the relayer (SDN list, funder scan). `Dockerfile` and `package.json` do not change.

### Phase 4: Shared package purge

- `yarn-project/watcher-lib`: delete `findContractCreationBlock` in `log_scan.ts` with its test. `scanFundersInRange` stays (renamed parameter). The `Sipa*Screener` classes stay for the resolver.
- `yarn-project/l1-contracts/src`: delete `readSipaSwept` (`sipa.ts`), `readRegistrationSIPAImplementation` (`sipa_factory.ts`), `deposit_subsidy_manager.ts` and `IDepositSubsidyManagerAbi`, `encodeIntentPayload`, `decodeIntentPayload` and their cases in `intent.test.ts` (the `(intentData, proofs)` frame no longer exists on the wire). `encodeSweep`, `encodeDeploySIPA`, `encodeDepositIntentData`, the registration intent codec, `predictSIPA`, `readDepositSIPAImplementation` stay; the first two now serve `buildDepositSweepOperation`.
- `yarn-project/atlatl-js/src/l1_submission_batcher.ts`: delete `L1SubmissionType.SipaSweep`.
- `yarn-project/telemetry/src/metrics.ts`: delete `RELAYER_SWEEP_COUNT` and `RELAYER_SWEEP_PENDING` and their registry entries; `RELAYER_SDN_LIST_AGE` stays; reword the `RELAYER_TIPS_RECEIVED` comment. `attributes.ts`: drop `deposit_sweep` from `RELAYER_SUBSYSTEM`, `sipa_broadcaster` and `l1_transfer_discovery` from `RELAYER_STREAM`; `blocked`, `unscreenable`, `screening_error` stay (now emitted by the L1-operation path); `gas_too_high` goes if no other emitter remains. Do this after every emitter is gone; the values are validated at record time.

### Phase 5: End-to-end tests and CI

- Delete `yarn-project/end-to-end/src/e2e_deposit_relayer_submission.test.ts`.
- New `e2e_deposit_l1_operation_relayer.test.ts`: fund a SIPA, broadcast through the resolver path (`broadcastSipa` helper with `buildDepositSweepOperation`), run the relayer with `modes: ['l1-operations']`, assert the sweep landed through `OperationExecutor` and Multicall3, assert the payout reached the relayer, then a top-up rebroadcast re-sweeps through the bare-sweep target, then a SIPA funded from a listed address is `blocked` by the relayer even though the broadcast happened (the resolver screen is bypassed on purpose in this case by broadcasting from the test), then a SIPA with no funder inside the lookback defers as `unscreenable`. Keep a direct warm-sweep measurement as the `CHEAPEST_SIPA_SWEEP_GAS` drift guard.
- Rewrite `e2e_deposit_to_withdrawal_relayer.test.ts` to `modes: ['l1-operations', 'withdrawals']` with the new broadcast; delete its deposit-mode config.
- Rewrite `resolver_service.test.ts` to poll `L1Operation` logs with the shared `extractL1Operations`, assert the target and the decoded sweep match the resolved SIPA, and keep the note-hash assertion and the resolver-side OFAC case.
- `e2e_l1_operation_relayer_submission.test.ts`: the mock operation now passes through the screen; assert a listed target is blocked.
- `test_utils/relayer_harness.ts`: keep the SDN fixture server and `sdnUrl` (the screen needs them); keep `sipaBroadcaster`, `sipaFactory`, `depositSubsidyManager` in the manifest writer.
- `.github/workflows/ci-e2e.yml` and `ci-required.yml`: replace the two deposit suites with the new one.
- `yarn-project/scripts/src/ops/register_name.ts`: repoint the TODO from the deleted test to the new one.

### Phase 6: Deploy, infra, telemetry

- `yarn-project/scripts/src/deploy/steps/relayer.ts`: `OXIDE_RELAYER_MODES` default `withdrawals,l1-operations,fpc-funding`.
- `deploy/relayer-stage.sh`: drop the passthroughs for `REWARD_RECEIVER`, `MIN_PROFIT`, `RESOLVER_SCOPE`, `RESOLVER_ALLOWLIST`, `DEPOSIT_POLL_INTERVAL_MS`, `SWEEP_RETRY_BACKOFF_MS`; keep `SDN_URL`, `FUNDER_LOOKBACK_BLOCKS`, `LOG_SCAN_WINDOW`; update the header comment.
- `deploy/services/systemd/oxide-relayer.service` and `infra/bootstrap/main.tf` ECR description: reword "SIPA deposit sweeper".
- `infra/modules/relayer-host/alarms.tf`: keep the SDN-screener-down alarm (it stays the liveness signal behind `oxide-critical-labs-relayer-stopped`); rename `sipa-blocked` and `sipa-unscreenable` to `l1-operation-blocked` and `l1-operation-unscreenable` on the L1-operation metric and reword the runbook text (no `known_sipas` table). `variables.tf` and `infra/bootstrap/alerting.tf`: wording only.
- `infra/modules/relayer-host/dashboard.tf`: delete the sweep, sweep-defer, and sweep-backlog expressions and widgets; keep SDN age, watcher age, gas, tips, L1-operation widgets; add blocked and unscreenable to the L1-operation outcome and defer widgets; add a per-target split if the attribute lands.
- `infra/modules/otel-collector/config.yaml.tftpl`: drop `sweep` from the two metric regexes.

### Phase 7: Docs and scorecards

- `engineering-design-docs/l1_operations.md`: widen the problem statement (deposits are the first-class use, refunds the second), describe the two deposit calldata shapes and the payout-token rule, describe the rebroadcast-reopens rule, add a "Screening" section for the simulation-keyed screen (parties, exemptions, source of funds, `blocked`, `unscreenable`), and fix the profit-policy section per decision 1.
- `engineering-design-docs/sipa.md`: rewrite the "Relayer" section as "Relaying": the resolver broadcasts an L1 operation, any L1-operation relayer executes it, and the relayer's screen is the generic one in `l1_operations.md` (keep the "second, independent gate" sentence, pointing there; drop the SIPA-specific window prose and the recovery-address mention; keep the two accepted risks, restated for the simulation screen). Update the summary bullet, the `broadcast_sipa` sketch, the "Broadcasting" section (operation instead of payload, executor as the named relayer, top-up rebroadcast, retention window), the Pool section (subsidy manager is broadcaster-chosen), and the SIPA contract section (deployed and swept by whoever executes the operation).
- `engineering-design-docs/trust_model.md` and `oxide.md`: the relayer lines that mention sweeps.
- `scorecards/relayer-scorecard.md`, `oxide-periphery-scorecard.md`, `deployment-env-manifest-scorecard.md`, `scorecard-template.md`, `user-journeys.md`: the deposit journey moves from the relayer to the resolver plus the L1-operation channel; the relayer's screening claim moves to "every L1 operation".
- `yarn-project/scripts/README.md` and `ops/mint_and_deposit.ts`: wording only.

## Rollout

1. Merge phase 1, phase 2, and the relayer screen (first half of phase 3). Nothing changes on a running stage until the new `SIPABroadcaster` is deployed, and the relayer screens L1 operations from the moment it is deployed.
2. Per stage: deploy the new `SIPABroadcaster`, update the manifest (`l2SipaBroadcaster`), re-run the resolver cutover with the two new env vars. No L1 redeploy.
3. Deploy the relayer with the new modes and the resolver with the new config. The relayer already runs `l1-operations`, so a new resolver and an old relayer coexist: the old relayer never sees `SIPABroadcast` again, but its `l1-operations` mode picks the deposits up (unscreened until the new relayer is deployed, so deploy the relayer first).
4. SIPAs broadcast before the switch and still unswept are already known to the old relayer's deposit mode until it is replaced; anything left over is swept by the resolver rebroadcast (records inside the retention window) or a one-off `broadcast_l1_operation` ops call with the same calldata. Old `SIPANote`s stay in the old broadcaster; `sync_deposits.ts` takes a list of broadcaster addresses if stage history matters.
5. Merge the rest of phase 3 and phases 4 to 7.

## Validation

- Noir: `./noir-projects/bootstrap.sh sipa_broadcaster_contract oxide_lib`; `gen_constants` drift check; `./l1-contracts/bootstrap.sh build` for the regenerated constants file.
- TS per package: `(cd yarn-project && yarn workspace @oxide/<pkg> run test)` for `oxide-lib`, `oxide-client`, `l1-contracts`, `resolver-service`, `watcher-lib`, `oxide-relayer`, `telemetry`, `scripts`.
- E2E: `e2e_deposit_l1_operation_relayer`, `e2e_deposit_to_withdrawal_relayer`, `resolver_service`, `e2e_l1_operation_relayer_submission`, `e2e_swap_on_withdraw`, `e2e_fpc_funding`, `e2e_frozen_deposit_refund`, `e2e_frozen_notes_refund` (the last two now pass through the screen's portal exemption).
- `./bootstrap.sh format --check`; `./bootstrap.sh lint` in full because the change crosses workspace boundaries and generated outputs.
- Terraform plan on the infra modules touched.
- Confirm the stage read RPC provider serves `eth_simulateV1` or `debug_traceCall` before the relayer deploy.

## Out of scope

- Any L1 contract change. A `SIPAFactory.sweep` entry that deploys and sweeps in one call would let a deposit target the factory directly instead of Multicall3, but it changes the factory bytecode, which every SIPA address and the resolver module pin. Not needed for this purge.
- `SIPANote` shape (the unused intent-hash limbs).
- A registration-intent broadcaster (nobody broadcasts registrations today; the 4k tier is reserved for it).
- Metering L1-operation payouts as tips (GK-894).
