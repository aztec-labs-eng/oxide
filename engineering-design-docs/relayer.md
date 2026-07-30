## Summary

This document defines the Oxide relayer: permissionless software that watches public Oxide state and submits profitable L1 transactions for:

- **Deposits**: deploy and sweep SIPA contracts, routing funds through the deposit pool into the Aztec inbox.
- **Withdrawals**: finalize L2 -> L1 withdrawal-shaped operations through Atlatl's Pool once the relevant L2 message is consumable.
- **L1 operations**: execute arbitrary self-profitable L1 calls broadcast on L2 (see [l1_operations.md](./l1_operations.md)) through the `OperationExecutor`.

Terminology: a **SIPA** (Segregated Incoming Payment Address) is the counterfactual L1 address a sender deposits to; the **SIPA Contract** is the contract deployed there; the **SIPA Resolver** resolves a name to a SIPA and broadcasts information for relayers on L2.

The system is designed such that:

- Deposit recipients do not need to submit L1 transactions to sweep SIPA deposits, and withdrawal users do not need to submit L1 transactions to finalize tipped withdrawals.
- The relayer is operator-neutral and anyone can run it with their own infrastructure.
- The Labs relayer has no privileged protocol role. It uses the same publicly available logs, contracts, node APIs, and enclave finalization flow as any other relayer.

Public operator one-liner:

```bash
docker run aztec-labs/oxide-relayer:latest run \
  --env-registry https://<oxide-env-registry>/prod.json \
  --version v4 \
  --l1-rpc https://<ethereum-rpc> \
  --aztec-node https://<aztec-node> \
  --signer keystore \
  --keystore /data/relayer.json \
  --keystore-password-file /run/secrets/relayer-keystore-password \
  --modes deposits,withdrawals
```

The one-liner resolves Portal, L2 token, rollup version, enclave endpoint, and deposit-discovery contracts from the env registry. The operator supplies L1 RPC, Aztec node, and a funded L1 signer.

---

## Scope

The relayer does not decide whether a deposit or withdrawal is valid. It reconstructs candidate work from logs, checks it against contracts and node APIs, estimates profitability, simulates the L1 call, and submits only if the transaction passes configured profitability checks.

The relayer has two required functionalities:

- `deposits`: fulfill SIPA deposits.
- `withdrawals`: process tipped withdrawals.

A third optional mode, `l1-operations`, executes L1 operations broadcast on the SIPA broadcaster (primarily old-version frozen withdrawals, but the channel is generic). The relayer never interprets an operation: it quotes the execution through the `OperationExecutor` and submits only if the payout clears its profit policy.

The withdrawal mode covers withdrawals both before and after a portal freeze. All are backed by a published L2 withdrawal log, so they share the same discovery path; a freeze only changes how requests are built (see Freeze Handling).

The three proof-based refunds (`refundFrozenNotes`, `refundFrozenDeposit`, `refundUnprocessedDeposit`) are built from private witnesses and published off-chain as user-prepared bundles, so they cannot be discovered by a chain watcher. They ship as a separate optional `refunds` mode fed by a bundle source (see Refund Bundle Intake), and are not required for the first release.

_Note:_ Atlatl prover submission and prover reward claiming are part of the broader incentive system, but are not on the withdrawal processor's critical path. They can be implemented as a separate relayer mode or separate service.

---

## Components

### Relayer CLI

The public package exposes a single long-running command:

```bash
oxide-relayer run \
  --env-registry https://<oxide-env-registry>/prod.json \
  --version v4 \
  --l1-rpc https://<ethereum-rpc> \
  --aztec-node https://<aztec-node> \
  --signer keystore \
  --keystore /data/relayer.json \
  --keystore-password-file /run/secrets/relayer-keystore-password \
  --modes deposits,withdrawals
```

For local and public Docker use, state is stored in SQLite under `/data`. The state file is bound to the selected deployment; operators use a different state path when the selected env registry version resolves to different deployment contracts. In AWS, the same code can use a DynamoDB state adapter selected by config.

### Signer

The relayer should support several signer backends:

- `keystore`: the default public-operator path. The relayer reads a standard encrypted JSON keystore (Ethereum V3 format) and decrypts it with a password supplied through a password file or interactive prompt.
- `env`: for development/CI envs. The relayer reads a raw private key from an environment variable such as `L1_PRIVATE_KEY`.
- `aws-secrets-manager`: the simple Labs production path. The relayer task reads signing material from a scoped AWS secret.
- `websigner`: the preferred production path once available. The submitter builds transactions locally, sends signing requests to a remote signer, verifies the returned signature belongs to the configured relayer address, and broadcasts through its own L1 RPC.

_NOTE:_ A websigner integration needs:

- configured signer address, chain id, and endpoint URL
- authenticated transport, preferably mTLS or a scoped bearer token
- support for EIP-1559 transaction signing
- deterministic "sign this transaction" semantics, with no gas, nonce, recipient, calldata, or value mutation by the signer service
- post-signature recovery checks before broadcast
- health checks and latency metrics, since signer unavailability directly stalls withdrawals and deposits

These would be up to the operator to setup & maintain.

### Config sources

The relayer has two config surfaces: public deployment data from the env registry, and operator-local runtime config supplied through CLI flags, environment variables, secrets, or deployment-specific config stores.

The public env registry is the same `<env>.json` document shared with clients; the relayer consumes it directly. From the selected `versions.<version>.current` record it reads:

```
portal
l2Token
rollupVersion
enclaveUrl
l2SipaBroadcaster
depositSubsidyManager
withdrawalSubsidyManager
operationExecutor
```

The L1 `accountRegistry` is env-shared, not per-version, so it comes from the document's `shared` block.

Field requirements are scoped to the enabled modes: withdrawals need `enclaveUrl`, deposits need `accountRegistry` and `l2SipaBroadcaster`, l1-operations needs `l2SipaBroadcaster` and `operationExecutor`, and `portal` / `l2Token` / `rollupVersion` are always required. A withdrawals-only relayer is therefore not blocked on the deposit-discovery fields, and vice versa.

The Atlatl Pool is not a published field. The Portal pins it as an immutable (`POOL`) and is the authoritative source, so the withdrawal processor reads the pool address directly from the resolved Portal rather than from the registry — this removes a second source of truth that could drift from what the Portal actually authorises.

Operator-local runtime config includes:

- registry selection: env registry URL and version selector
- node and signer access: L1 RPC URL, Aztec node URL, signer backend, keystore path, websigner URL, signer address, and signer auth material
- execution policy: enabled modes, state backend, submission controls, profitability thresholds, gas limits, and optional reward receiver
- prover rewards: the Pool pays prover-claim rewards to the claim transaction's sender, which must be the prover credited by the proof — claims cannot be relayed for a distinct prover, so that prover's own key must submit them. The relayer's early-proof mode only quotes subsidies (against the signer address) to decide whether a partial proof is worth submitting; it never claims.
- early-proof policy: minimum partial-epoch profit, minimum profit margin in basis points of the reward value, and per-checkpoint proving cost, all in the price oracle's common quote currency (`--early-proof-min-profit`, `--early-proof-min-profit-margin-bps`, `--early-proof-proving-cost-per-checkpoint`). Unset values fall back to the defaults (0s).
- deposit policy: resolver scope and resolver allowlist
- subsidy-manager addresses: `--deposit-subsidy-manager` names the DepositSubsidyManager funding deposit sweeps, `--withdrawal-subsidy-manager` the WithdrawalSubsidyManager funding Pool withdrawal batches and early prover tips. Both default to the env registry's `depositSubsidyManager` / `withdrawalSubsidyManager`. The CLI flag / `OXIDE_RELAYER_*` env var override the default. A submitting mode with neither errors.
- `OperationExecutor` address: the l1-operations mode defaults to the version's published `operationExecutor`; `--operation-executor` overrides it. The executor pays whoever calls it, so an operator that does not trust the published deployment substitutes its own.
- refund intake: optional bundle source

The sender-funded deposit fee is a flat amount compiled into the `DepositFeeStore` each SIPA pins; the Pool reads it from that contract at sweep time, and the DepositSubsidyManager tops up the relayer reward if needed.

`resolverScope` controls which resolver entries the relayer serves:

- `all`: serve every active resolver discovered from the SIPA registry.
- `allowlist`: serve only resolver addresses in `resolverAllowlist`.

`resolverAllowlist` is only required when `resolverScope=allowlist`. Labs production can choose either mode without publishing that choice in the public env registry.

### Watchers

Watchers are running promises. They maintain chain cursors and persist the minimum state needed to resume.

- Deposit watcher reads SIPA broadcaster logs into a list of known SIPAs, matches L1 `Transfer` logs against them, and periodically checks each one's balance directly.
- Withdrawals mode runs the Atlatl `OxideTippedWithdrawalProcessor`: L2 block stream discovery, wait-for-proven, TEE finalization via the configured enclave, profitability batching, and `Pool.processWithdrawalsAllowingSkip`.
- L1 operation watcher reads `L1Operation` public logs from the SIPA broadcaster and recovers each operation's payload from the broadcast tx's public call arguments (fetched from the node, which holds the tx until finalization).

### Submitter

The submitter controls access to the L1 signer. It pulls pending work, revalidates it against current chain state, simulates the exact transaction, signs locally or through a remote signer, broadcasts, and records the result.

Submission can be disabled without stopping the relayer (`DISABLE_SUBMISSION`). When submission is disabled, watchers keep running — logs are watched, cursors advanced, and pending work recorded — but the submitter does not run at all, so no gas estimation, profitability check, or signing happens. Withdrawals mode requires submission and does not start when it is disabled.

Submitter uses L1TxUtils for nonce management which allows a single EOA to send multiple TXs in the same L1 slot.

A tx still unmined after 5 L1 blocks is cancelled. Deposits and withdrawals share one signer and nonce sequence

---

## Data Model

The relayer stores only operational state. Persistent for restarts.

```
LogCursor {
  source              // sipaBroadcaster, l1TransferDiscovery, l1OperationBroadcaster
  networkName         // eth network (mainnet, sepolia, anvil) or aztec network (mainnet, testnet, staging, devnet)
  address             // EthAddress for L1 streams, AztecAddress for L2 streams
  blockNumber         // last fully-processed block; for the L2 streams this is the proven tip
  blockHash           // block hash at blockNumber; set only for reorg-aware streams (l1TransferDiscovery)
  updatedAt
}

KnownSIPA {
  sipaBroadcaster
  l2LogId
  resolver            // optional; omitted when multiple registered resolvers share the deposit pool
  recipientCommitment
  recoveryAddress
  rollupVersion
  depositPool
  depositFeeStore
  resweepable         // false: the SIPA sweeps once, then it is retired
  retiredAt           // set once a non-resweepable SIPA has been swept; retired SIPAs leave the watch set
  sipa
  lastBalanceCheckedAt // last balanceOf check; undefined until the first one runs
}

PendingSIPASweep {
  sipa
  token
  lastCheckedAt
  nextCheckAt
  lastReason          // unprofitable, gas_too_high
}

SIPASweepTrigger {
  triggerId           // balance:<chainId>:<token>:<sipa> or transfer:<chainId>:<txHash>:<logIndex>
  sipa
  token
  source              // balance or transfer
  chainId
  block               // transfer triggers only
  txHash              // transfer triggers only
  logIndex            // transfer triggers only
  balance             // balance triggers only
  observedAt
}

WithdrawalJob (durable subset; the live pipeline keeps the full job in memory)
  id                  // portalId:withdrawalTxHash:withdrawalIndex
  portalId            // lowercased L1 portal address
  epochNumber
  checkpointNumber
  blockNumber
  withdrawalTxHash
  content             // L2->L1 message content
  messageHash
  operationSelector   // withdraw
  l1Recipient
  processorTip
  proverTip
  policyData
  withdrawalIndex
  status              // discovered or failed on disk; proven/candidate/retrying exist only in memory
  retries
  failureReason       // set on a failed tombstone
}

DiscoveryCursor (bounded history, most recent 50)
  checkpointNumber
  blockNumber         // last block of the checkpoint
  blockHash           // pins the cursor to a fork for restart re-org detection
}

RefundBundleJob {
  id                  // replay key: the nullifier / withdrawalId the portal consumes
  operationSelector   // refundFrozenNotes, refundFrozenDeposit, refundUnprocessedDeposit
  source              // bundle source the relayer fetched it from
  recipient
  amount
  processorTip
  bundle              // public inputs, proof bytes, TEE signature
  expectedReward
  status              // queued, deferred, submitted, confirmed, skipped, failed
}

L1TxState {
  account             // sender EOA
  id                  // per-account monotonic state id
  status              // SENT, SPEED_UP, CANCELLED, MINED, NOT_MINED
  nonce
  txHashes            // initial + speed-up replacement hashes at this nonce
  cancelTxHashes      // 0-value self-sends used to cancel a timed-out tx
  gasLimit
  gasPrice            // maxFeePerGas, maxPriorityFeePerGas
  request             // to, data, value
  sentAtL1Ts
  lastSentAtL1Ts
  receipt             // set when MINED
}

DepositTxLink {
  depositAddress
  token
  account             // EOA the L1TxState is filed under
  stateId             // L1TxState id of the in-flight sweep
  txHash
  submittedAt
}

PendingL1Operation {
  operationId         // keccak(target, payoutToken, calldata): rebroadcasts collapse into one row
  sipaBroadcaster
  l2TxHash            // broadcast tx; provenance only
  l2BlockNumber
  target
  payoutToken
  calldata            // recovered payload bytes
  status              // pending, executed, dropped; terminal rows block re-discovery
  attempts            // failed executor simulations; drop past the retry budget
  lastCheckedAt
  nextCheckAt
  lastReason          // unprofitable, gas_too_high, simulation_reverted
}

L1OperationTxLink {
  operationId
  account             // EOA the L1TxState is filed under
  stateId             // L1TxState id of the in-flight execution
  txHash
  submittedAt
}
```

`KnownSIPA` is metadata from SIPA broadcaster logs. Each `PendingSIPASweep` is one `(sipa, token)` sweep target. `SIPASweepTrigger` stores metadata about why that target was considered; transfer coordinates are not work-item identity, but transfer-sourced triggers double as funding-proof candidates at sweep time. Retry/backoff (`nextCheckAt`, `lastReason`) is set per target. A later transfer to the same target wakes it by clearing backoff.

`L1TxState` keeps record of every L1 transaction the relayer submits. On restart we reload rows that are still in flight and resume watching them until they settle. `DepositTxLink` pairs a sweep target with its in-flight `L1TxState`, so each poll can check the target against the row's status.

Log cursors:

- `sipaBroadcaster`: SIPA broadcast logs. Each poll queries the per-broadcaster tag from the proven cursor through the L2 head, anchored to the head block hash. The node applies the block range and handles cursor pagination within it. The stored cursor is the proven tip, capped at that poll's head.
- `l1TransferDiscovery`: every supported-token `Transfer` log, unfiltered by recipient. Reorg-aware: it stores a block hash and can rewind, dropping any `SIPASweepTrigger` rows from the rewound range. A failed scan doesn't move the cursor, so the next poll rescans the whole range instead of resuming partway.
- `l1OperationBroadcaster`: `L1Operation` public logs. Same proven-tip cursor discipline as `sipaBroadcaster`: the unproven window is re-scanned every poll, which is idempotent because operations are content-keyed and terminal rows are never resurrected.

Withdrawal discovery does not use a `LogCursor`; it tracks its own `DiscoveryCursor` history (see Withdrawal Job Persistence).

For public one-line mode these tables live in SQLite. For Labs AWS we can map to DynamoDB tables with idempotent conditional writes and short leases for work ownership where the worker pool needs them.

---

## Deposit Flow

The relayer is scoped to a SIPA registry plus an SIPA broadcaster. The intended topology is:

```
one SIPA registry per ENS domain / Oxide deployment
one SIPA broadcaster per SIPA registry and rollup version
many resolver entries in that SIPA registry
many deposit pools, selected by those resolver entries
many subsidy managers, selected by the relayer at sweep time
```

The relayer discovers deposit addresses from SIPA broadcaster logs, learns if / when they are funded, and sweeps each funded SIPA once it is profitable.

1. Maintains an active resolver table from SIPA registry resolver events.
2. Decodes `(recipient_commitment, recovery_address, deposit_pool, deposit_fee_store, resweepable)` from the configured SIPABroadcaster log. The rollup version is the configured rollup version of the SIPABroadcaster deployment.
3. Checks that `(deposit_pool, deposit_fee_store)` appears on at least one in-scope resolver entry (unless the operator has explicitly disabled registry validation.)
4. Checks the rollup version against the env registry and the pool's `rollupVersion()`.
5. Recomputes the SIPA contract's create2 address through the configured SIPA registry.
6. Upserts the SIPA and constructor metadata into `KnownSipa`.

**Funding.** A SIPA becomes a sweep target once it holds a supported-token balance; a later top-up re-wakes a backed-off target. Two independent mechanisms feed this.

**Transfer scan.** The relayer scans every supported-token `Transfer` log past the `l1TransferDiscovery` cursor, unfiltered by recipient, and matches each batch against `known_sipas` with one indexed lookup, excluding blocked and retired SIPAs. Each match upserts the `(sipa, token)` pending target, clears retry backoff, and records the transfer in `SIPASweepTrigger`. The cursor advances only once a full scan succeeds; a failed scan leaves it untouched, so the next poll rescans the whole range instead of resuming partway.

**Balance check.** Independently, the relayer calls `balanceOf` for every supported token on every known SIPA that is neither blocked nor retired: once when first discovered, then again roughly daily, capped per poll so a large SIPA set is spread across several polls instead of checked all at once. This catches a deposit that a missed or delayed transfer log would otherwise leave unswept. A nonzero balance upserts the pending target and records a balance-sourced trigger.

For each due `(sipa, token)` target, the submitter:

1. If the target has a `DepositTxLink`, reconciles it against the persisted `L1TxState`. A `MINED` success deletes the link and, if the SIPA balance is zero, the target — a nonzero balance means a top-up landed after the sweep, so the target is rescheduled to re-sweep. For a non-resweepable SIPA a `MINED` success instead retires the `KnownSIPA`: the contract rejects any further sweep, so the relayer stops watching it and any balance left behind is reachable only through the recovery flow. Any other terminal status clears the link and reschedules the target; a non-terminal status waits without re-broadcasting.
2. If the SIPA is non-resweepable, deployed, and its on-chain `swept` flag is set (someone else swept it), retires the `KnownSIPA` and stops.
3. Reads the current SIPA token balance from L1. If the balance is zero, deletes the target's rows.
4. Revalidates rollup version, pool, supported input token, deposit fee, granted subsidy, and the chosen subsidy manager's balance from current chain state.
5. Selects the funding transfer the sweep will prove (see below); no provable candidate defers the target.
6. If the sweep is unprofitable under current gas/price/subsidy conditions, updates `lastReason` and `nextCheckAt` for the target. This is the replacement for a deposit job's `deferred` status.
7. Simulates the deploy-and-sweep transaction.
8. Submits if the expected tip exceeds the gas cost and configured minimum profit, writes a `DepositTxLink` to the resulting `L1TxState`, and starts monitoring in the background.

An undeployed SIPA is deployed and swept atomically through a Multicall3 `aggregate3` batch:

```solidity
registry.deploySIPAContract(recipientCommitment, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable);
SIPA(sipa).sweep(token, relayer, subsidyManager, fundingProof);
```

**Funding proof.** `SIPA.sweep` relays exactly one proven funding transfer: it verifies a Merkle-Patricia inclusion proof of the funding receipt under a canonical block header's receiptsRoot, screens the transfer's sender against the SIPA's sanctions oracle, and relays the transfer's amount. The relayer builds that proof at sweep time: it picks the newest provable `Transfer` to the SIPA — from the recorded transfer triggers, falling back to a log scan of the provable window for balance-discovered SIPAs — skipping candidates whose amount exceeds the current balance or whose funding id the SIPA already consumed. It then refetches the funding block's receipts (`eth_getBlockReceipts`), re-encodes them into the consensus receipts trie, proves the funding receipt, and re-encodes the block header; both re-encodings are self-checked against the RPC-reported receiptsRoot and block hash before submission. Provability is bounded by the EIP-2935 history window (8191 blocks): a funding older than that cannot be swept and its balance is reachable only through the recovery flow. A SIPA holding several fundings is swept once per funding — a confirmed sweep that leaves a balance reschedules the target.

The relayer address passed to `sweep` is the submitter EOA or a configured reward receiver, and the subsidy manager is selected from the relayer's configuration.

For pools that swap input tokens before portalling, the pending sweep records the token observed at the SIPA. Reward denomination and expected reward are reloaded from current pool, fee-store, and subsidy-manager state during evaluation instead of being stored as authoritative DB fields.

**Deposit-pool trust.** The SIPA address is a create2 commitment over `(recipientCommitment, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable)`, so the deposit pool is fixed in the address itself. A sender resolves those components before funding and computes the address from them; sending funds to a SIPA is the sender consenting to that specific pool. The pool is the sender's chosen counterparty, not something the relayer or protocol validates on the sender's behalf — a pool that keeps the swept balance instead of portalling it is the sender's counterparty risk, the same as sending to any wrong address. The `(deposit_pool, deposit_fee_store)` registry check (discovery step 3) exists only to scope which resolvers a relayer serves, not to vouch for pool honesty.

The relayer is not a custodian. It executes the sweep the sender already committed to and protects only its own economics: it simulates the deploy-and-sweep and submits only when the reward it receives exceeds gas cost plus minimum profit. It does not verify the funds reach the bridge, because a pool that pays the relayer its fee has satisfied the only thing the relayer is exposed to. A malicious pool can pay that fee and keep the rest, but that outcome is bounded by the sender's pool choice, above.

### Deposit Profitability

Deposit rewards are paid in the swept token.

```
depositFee = DepositFeeStore(known.depositFeeStore).depositFee(token)
subsidy = subsidyManager.depositSubsidy(portal, token, depositFee)
expectedReward = depositFee + subsidy
gasCostInToken = gasLimit * maxFeePerGas * ethTokenPrice
expectedProfit = expectedReward - gasCostInToken
```

The job is profitable when:

```
expectedProfit >= minProfit(token)
```

The fee is a contract constant; the basefee-driven subsidy and gas prices are the inputs that move between evaluations, so the subsidy quote is reloaded immediately before simulation and again in the simulated call path.

`maxFeePerGas` is set to the highest value that still leaves the job profitable at the current reward. The actual fee paid is `min(maxFeePerGas, basefee + priorityFee)`, so a high cap lets the tx survive a basefee spike without resubmission. Subsidy rises with basefee.

The relayer should use conservative gas limits and prices:

- Estimate gas from a fresh simulation.
- Include a configurable safety multiplier.
- Convert ETH gas cost to token terms using a configured oracle
- Refuse dust deposits whose reward cannot cover the deploy-and-sweep cost.

### Deposit Race Handling

Deposit jobs are permissionless and can be raced.

The relayer can mitigate avoidable losses by:

- Simulating immediately before broadcast.
- Treating "already deployed", "already swept", and "zero balance" outcomes as terminal skips after confirmation.
- Capping retries and replacement fees.

Other than using private L1 txs, frontrunning cannot be eliminated. The protocol must remain safe when several relayers race to sweep the same deposit.

---

## Withdrawal Flow

The withdrawal flow processes withdrawal-shaped operations through Atlatl.

For each published withdrawal log, the relayer:

1. Fetches the withdrawal transaction effect and decodes the `withdrawalPublishing` log.
2. Reconstructs `(recipient, amount, processorTip, proverTip, randomness, tee withdrawal signature)`.
3. Verifies that the matching L2 -> L1 message was emitted by the configured L2 token.
4. Waits until the tx’s checkpoint is proven on L1.
5. Resolves the archive root for the proven checkpoint.
6. Builds the TEE finalization witness: tx effects, archive membership hints, the original withdrawal signature, anchor-block membership proof, and signer-approval proof.
7. Requests a TEE finalization signature from the configured enclave endpoint.
8. Validates the returned signature against the Portal's registered enclave key and the expected withdrawal message.
9. Builds a `Pool.processWithdrawalsAllowingSkip` request using that signature.
10. Batches compatible withdrawals and submits when profitable.

The current client code already has most of the builder surface:

```tsx
buildProcessWithdrawalRequest(ctx, {
  txHash,
  archiveRoot,
  withdrawalIndex,
});
```

The relayer wraps that helper inside the Atlatl withdrawal processor, which owns discovery, waiting, batching, profitability, and submission.

### Withdrawal Job Persistence

The withdrawal processor persists its work so a relayer restart resumes where it stopped. State is a write-through cache: the live pipeline holds full jobs in memory, and each mutation also writes a durable subset to SQLite.

Build artifacts — the Outbox membership witness, its leaf id, and the encoded `processData` — are never persisted. Each embeds an Outbox path bound to the proven length of its epoch at build time, so reusing a stale one after a re-org would submit against the wrong root. On load, every job with a built status is reset to `discovered` and its artifacts are rebuilt from current chain state; a `failed` tombstone stays failed.

Discovery advances a checkpoint-keyed cursor recording each checkpoint's last block: its number and its block hash. The store retains the most recent cursors. On restart the processor walks them newest-first, comparing each stored block hash against the node's block at that height; the first match is the canonical resume point, and discovery restarts at the next block. A match behind the newest cursor means the chain re-orged while the relayer was down, so jobs and cursors beyond the match are pruned first. If no cursor matches, the processor refuses to start rather than prune: a re-org deeper than the retained history cannot happen against proven checkpoints, so a total mismatch almost always means the state database belongs to a different chain or rollup. A re-org observed live prunes the same way — jobs and cursors past the last surviving block are dropped — and never records a cursor for the pruned range: a replacement checkpoint can reuse a pruned checkpoint's number with different content, so coverage is claimed only as discovery actually observes it.

A job that exhausts its retry budget, or hits an unrecoverable build or submission error, becomes a `failed` tombstone rather than being deleted, so persisted history is never silently lost. The retry budget — how many times a job may be re-queued after a failed build or submission before it is dropped — is set by `--withdrawal-max-retries`. Only two outcomes hard-delete a job: an Outbox-confirmed withdrawal, and a job orphaned by a re-org.

On a fresh database the discovery start point is the first block of `--withdrawal-start-checkpoint` when that option is set, and otherwise genesis — never the proven tip, which would silently skip any pending withdrawal already proven below it. Once the store holds a cursor, the cursor wins and the start option is ignored.

The AWS staging path never deletes the state database on restage. It binds the state path to the deployment's contracts (scoped by portal address), so an ordinary redeploy reuses the existing store and preserves all persisted state — in-flight L1 transactions, retry counts, and tombstones, none of which are rederivable from chain. A genuine binding change (redeployed contracts) resolves to a fresh path and therefore a fresh database rather than opening against mismatched contracts. Deployment records the proven L2 checkpoint the portal was deployed against and passes it as `--withdrawal-start-checkpoint`, so a fresh database starts discovery there; no withdrawal can predate the portal, so the pinned start never skips one. When nothing is proven at deploy time the checkpoint is not recorded and the fresh start falls back to genesis.

### Freeze Handling

Withdrawals initiated on L2 before a portal freeze but never claimed on L1 stay finalizable through the ordinary `withdraw` operation, built exactly as when live — anchored on the burn's own checkpoint. Discovery and request-building are unchanged; only the boundary check differs:

- The processor monitors the portal's frozen state. Once frozen, it drops any burn the freeze no longer covers: a later epoch, or the freeze epoch beyond the freeze checkpoint. The boundary is re-checked against the current freeze snapshot at build time, so a freeze landing between a withdrawal's discovery and its finalization cuts it off if it now falls past the boundary.
- Everything at or before the boundary the portal accepts as an ordinary withdrawal: the signature-anchor checkpoint and message epoch sit at or before the freeze checkpoint and freeze epoch, and the outbox consume depth is capped at the freeze checkpoint count — all satisfied by the standard node-built membership witness for any pre-freeze message.

Reward shape and Pool submission are unchanged.

### Withdrawal Profitability

Withdrawal rewards are paid in the Portal's underlying token.

For a single withdrawal:

```
processorReward = processorTip + processorSubsidy
```

For a batch:

```
expectedReward = sum(processorTip + processorSubsidy)
gasCostInToken = gas_processWithdrawals * maxFeePerGas * ethTokenPrice
expectedProfit = expectedReward - gasCostInToken
```

The batch is profitable when:

```
expectedProfit >= minBatchProfit(token)
```

The batch thresholds are operator flags: `--withdrawal-min-batch-profit` (absolute, in the oracle's quote currency), `--withdrawal-min-batch-profit-margin-bps` (profit as a share of reward value), and `--withdrawal-min-batch-reward` (an absolute token-denominated reward floor passed to the Pool). `--withdrawal-min-tip` sets a per-withdrawal tip floor checked off-chain before selection; withdrawals tipping less are parked terminally — only a restart can requalify them. With the deployed WithdrawalSubsidyManager all subsidy is batch-level (per-op subsidy is always zero), so this plain tip bound is the per-withdrawal dust guard.

The relayer passes:

```
minProcessorReward = min per-withdrawal acceptable reward
```

so the Pool skips or rejects entries whose reward no longer meets the operator's floor.

`maxFeePerGas` is set to the SubsidyManager's gas-price ceiling whenever that exceeds the network estimate. Subsidy reimburses gas 1:1 up to that ceiling, so profit is the same anywhere in the range; a high cap lets the batch survive a basefee spike.

The operator's `allowUnprofitable` override (the same flag that forces deposit sweeps) also bypasses the per-withdrawal and per-batch profitability checks.

### Withdrawal Batching

Withdrawals can be batched together when they share:

- chain
- Portal
- Pool
- underlying token
- WithdrawalSubsidyManager or Pool subsidy policy

Batch size is bounded by:

- L1 block gas limit
- expected revert/skip rate
- per-batch max value at risk
- maximum time a profitable withdrawal should wait before submission

`processWithdrawalsAllowingSkip` is the default because another relayer may process some entries first. The relayer should cap stale entries per batch so skipped work does not dominate gas.

When selection finds a batch unprofitable, the jobs are held in the proven pool under a short backoff (default set above the price-oracle TTLs, tunable with `--withdrawal-deferral-backoff-ms`); a batch that cleared at selection but not at the submission-time re-price is deferred the same way. The backoff only throttles how often an unchanged set is re-priced; it never removes jobs from selection. The backoff applies only to price declines; a batch declined because it went stale (a re-org dropped one of its entries) returns to the pool with no backoff and is reselected on the next poll.

### TEE Dependency

Withdrawal finalization requires a TEE finalization signature after the withdrawal tx is included and a suitable archive root is known. The relayer constructs the finalization witness from public L2 data and calls a configured enclave endpoint to obtain the signature. It validates:

- the signature recovers to an enclave public key registered on the Portal
- the enclave PCR0 for that key is approved by the Portal
- the finalization output's message hash matches the expected withdrawal message

Labs can publish a public TEE endpoint through the env registry. Third-party relayers need access to that endpoint, public L2 data, and the Portal registration state.

---

## L1 Operation Flow

The L1 operation broadcast channel is specified in [l1_operations.md](./l1_operations.md); the relayer side is a discovery loop plus an execution loop over the same poll cycle.

Discovery. The watcher scans `L1Operation` public logs from the configured SIPA broadcaster through the _pending_ L2 head, the payload only exists while the node still holds the broadcast tx (checkpointed but not finalized), so waiting for proven would forfeit most of the window. For each new log it fetches the tx from the node, locates the `l1_operation_event()` calldata among the tx's public call arguments, decodes `(target, payoutToken, calldata)`, and persists a `PendingL1Operation` keyed by content hash. A tx the node no longer holds is logged and skipped: the payload is unrecoverable and the operation needs a rebroadcast.

Execution. For each due pending operation the submitter `eth_call`s `OperationExecutor.execute(target, calldata, payoutToken, 0)` from the signer address; the returned payout is what the operation yields right now. The floor is the transaction's own break-even: the estimated gas limit times the `maxFeePerGas` it will be sent with, converted into the payout token through the price oracle's inverse quote. A quote below the floor defers the operation; otherwise the transaction is submitted with the floor pinned as `minPayout`, so it only ever executes at break-even or better. Losing a race or any payout-lowering state change reverts instead of executing at a loss. The `--max-fee-per-gas` cap applies as everywhere else. Operators can point the relayer's L1 RPC at a private mempool (e.g. Flashbots Protect) so those reverts never land on-chain and cost nothing.

Lifecycle. An unprofitable quote defers with backoff and costs nothing. A _reverting_ quote burns one attempt, since it usually means the operation was executed by someone else or was never valid. The operation is dropped once `--l1-operations-max-retries` attempts are spent. A successful execution by the relayer's own tx marks the row `executed`. Terminal rows (`executed`, `dropped`) stay in the table so re-scanning the unproven window cannot resurrect them.

The channel is spam-exposed by construction (broadcasting is permissionless), but the cost of a garbage operation is one `eth_call` per retry, bounded by the retry budget.

---

## Refund Bundle Intake - out of cope for V1

The three proof-based refunds (`refundFrozenNotes`, `refundFrozenDeposit`, `refundUnprocessedDeposit`) cannot be discovered from chain data. They require private witnesses only the user holds (note preimages, the deposit message secret): the user generates the Noir proof and TEE signature themselves and publishes a bundle - operation selector, recipient, amount, processor tip, refund-specific public inputs, proof bytes, TEE signature - that anyone can submit through the Pool. There is no L2 log to watch, and post-freeze the L2 may not be producing blocks at all.

The relayer learns about these through a configured bundle source instead of a watcher:

- `--bundle-source <url|dir>`: an HTTP endpoint (a Labs-hosted bundle relay) or a local directory the relayer polls for new bundles. The env registry publishes the Labs bundle relay URL.
- The (potential) bundle relay itself is a separate service, not part of the relayer: it has a public submission surface and storage/abuse concerns, while the relayer keeps its no-inbound-access posture and is only a polling client of the bundle source.

Bundle handling rules:

- Bundles are untrusted input. The only validity gate is simulating the exact Pool call; bundles that fail simulation are dropped, not retried.
- The job id is the refund's replay key (the per-deposit siloed nullifier or `withdrawalId` the portal consumes), so duplicate submissions of the same bundle are idempotent and a refund already executed by another relayer is a terminal skip.
- Profitability is `processorTip + processorSubsidy` . Unprofitable bundles are parked in `deferred` and can be re-evaluated as gas prices and subsidy policy change.

---

## Testnet Deployment (dev/staging)

On the testnet envs the relayer is a per-version service: each deployed version owns one small egress-only EC2 host running one relayer bound to that version's env-registry record, Aztec node, and subsidy managers. The host is launched by the version's deploy pipeline (after the registry publish, before the resolver cutover) and terminated by the version's teardown; its SQLite state lives on the host and dies with it. Because each version has its own relayer, two versions relay concurrently — e.g. v4 keeps sweeping deposits and finalizing withdrawals while v5 is live and users migrate between them. The resolver record points at exactly one version at a time; the relayers are independent of that choice.

Each version signs with its own L1 key (`env` signer mode), seeded into the version's config scope at seed time and funded by hand. The derived address is published in the version's env-registry entry as `relayerAddress` so operators can look it up and fund it. Keys are never shared across versions or envs: concurrent relayers sharing a signer would race on L1 nonces. The key outlives host teardowns, so a redeployed version resumes with the same funded signer.

The host has no inbound surface — egress only, to the L1 RPC, Aztec node, enclave endpoint, env registry, and AWS APIs.

---

## Labs AWS Production Deployment

Labs will run the same relayer image as public operators. Below is a proposal for AWS architecture with managed state, monitoring, and deployment controls.

### AWS Shape

```
GitHub Actions
  -> ECR image tagged by git SHA
  -> Terraform / deploy workflow
  -> ECS Fargate service

ECS service: oxide-relayer
  -> reads L1 RPC, Aztec node, env registry
  -> watches L1/L2 sources and writes candidates to DynamoDB
  -> leases queued jobs from DynamoDB
  -> loads L1 signer config
  -> reads signing material only for local-secret signer modes
  -> calls websigner when configured
  -> calls a TEE endpoint for withdrawal finalization signatures
  -> validates returned withdrawal finalization signatures
  -> submits L1 transactions

DynamoDB
  -> cursors, jobs, L1 tx state, deposit tx links, leases

Secrets Manager
  -> relayer L1 signing material or websigner auth material
  -> L1 RPC URL
  -> optional price oracle credentials

(Optional) ECS Service: websigner
  -> Runs websigner service
  -> oxide-relayer connects to it for L1 tx signing

env registry
  -> public versioned Oxide addresses and endpoints

SSM Parameter Store
  -> operational flags and relayer policy

CloudWatch
  -> logs, metrics, alarms
```

### Network

The ECS tasks run in private subnets with egress through NAT. No inbound access is required.

Outbound destinations:

- Ethereum RPC provider
- Aztec node
- TEE endpoint for withdrawal finalization
- optional websigner endpoint
- AWS APIs
- optional private transaction relay
- optional price oracle

The relayer reads the TEE endpoint from the env registry and calls it to obtain withdrawal finalization signatures.

### Operational Flags

`DISABLE_SUBMISSION` is the production kill switch for transaction broadcast. Labs stores it in SSM so operators can pause submission without redeploying:

```
/oxide/prod/relayer/disable-submission = true
```

Public Docker operators can use the equivalent CLI/env setting:

```
--disable-submission
```

### Rollout

1. Build and push the relayer image tagged by git SHA.
2. Run migrations for DynamoDB table definitions if needed.
3. Deploy or update the ECS service with `DISABLE_SUBMISSION=true`.
4. Wait for relayer health and cursor catch-up.
5. Enable withdrawal submission first with a low max gas price.
6. Enable deposits.
7. Watch job age, failed simulations, revert rate, and relayer EOA balance.

Emergency stop is an SSM flag:

```
DISABLE_SUBMISSION=true
```

Watching and job discovery continue while submission is disabled.

### Monitoring

Minimum production alarms:

- relayer EOA ETH balance below threshold
- no relayer heartbeat
- L2 cursor lag above threshold
- L1 cursor lag above threshold
- withdrawal job age above threshold
- pending SIPA sweep age above threshold
- transaction revert rate above threshold
- transaction replacement count above threshold
- TEE finalization request failures or invalid returned signatures above threshold
- websigner failures or high signing latency above threshold
- RPC error rate above threshold
- subsidy or deposit pool reward balance below threshold

Dashboards should show:

- jobs discovered, submitted, confirmed, skipped, failed
- profit by token
- gas spend by token and operation
- average time from deposit publication to sweep
- average time from proven withdrawal to finalization
- signer nonce and pending tx count

---

## Public Operator Deployment

The public Docker path uses the same image and no AWS dependencies:

```bash
docker run aztec-labs/oxide-relayer:latest run \
  --env-registry https://<oxide-env-registry>/prod.json \
  --version v4 \
  --l1-rpc https://<ethereum-rpc> \
  --aztec-node https://<aztec-node> \
  --signer keystore \
  --keystore /data/relayer.json \
  --keystore-password-file /run/secrets/relayer-keystore-password \
  --modes deposits,withdrawals
```

Operators that already run a remote signer can use the same image without mounting signing keys into the container:

```bash
docker run aztec-labs/oxide-relayer:latest run \
  --env-registry https://<oxide-env-registry>/prod.json \
  --version v4 \
  --l1-rpc https://<ethereum-rpc> \
  --aztec-node https://<aztec-node> \
  --signer websigner \
  --signer-address 0x... \
  --websigner-url https://<signer>/ \
  --websigner-auth-file /run/secrets/websigner-token \
  --modes deposits,withdrawals
```

---

## Correctness and Idempotence

The relayer must tolerate restarts, retries, races, and reorgs.

- Jobs use deterministic ids and idempotent enqueue.
- Deposit submitter revalidates and simulates before each attempt.
- Withdrawal batches are revalidated inside the Atlatl processor before broadcast.
- Confirmed on-chain success is the only terminal success state.
- Reorgs, dropped transactions, reverted transactions, and already-processed work are handled explicitly.

---

## Weak Points and Possible Answers

- **Deposit races:** simulate immediately before broadcast; accept that permissionless relayers may race.
- **Subsidy exhaustion:** defer jobs whose configured reward source cannot cover the relayer's minimum reward.
- **Resolver scope:** default to all active resolvers in the configured SIPA registry; keep allowlist mode for incident response / operator flexibility.
- **Refund bundle hosting and stale tips:** treat bundle hosting as a separate service; relayers poll it and only submit bundles that are currently profitable.
