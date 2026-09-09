# Oxide Relayer

The purpose of oxide relayer is to finish actions on L1 on behalf of users without them needing to own ETH for gas.

Users pay the relayer in USD (DAI stablecoin).
The relayer prices each action against the L1 gas cost and only submits the ones that pay for themselves. Every flow is permissionless: nobody has to trust the relayer, and the relayer does not have to trust the data it reads.

The relayer is a single long-running process. It reads the deployment env manifest `<env>.v4.json` (`--deployment-env-manifest`) and pins one entry by portal (`--portal`, or the `OXIDE_PORTAL` environment variable). It runs all enabled modes for that deployment. The subsidy managers, the operation executor and the FPC funder come from the pinned entry. For withdrawals, it also runs for every other manifest entry with the same `rollupVersion`. The relayer does not start if the manifest has an entry that it cannot parse, or if the pinned entry publishes the zero address for a subsidy manager that an enabled mode needs.

Run `oxide-relayer run --help` for the full option list.

## How to run it

The relayer needs an L1 RPC, an Aztec node, the deployment env manifest and the portal to serve, a funded L1 signer, and a writable path for its SQLite state:

```bash
oxide-relayer run \
  --deployment-env-manifest https://<oxide-deployment-env-manifest>/prod.v4.json \
  --portal 0x<portal-address> \
  --read-l1-rpc https://<ethereum-rpc> \
  --aztec-node https://<aztec-node> \
  --signer keystore \
  --keystore /data/relayer.json \
  --keystore-password-file /run/secrets/relayer-keystore-password \
  --modes deposits,withdrawals
```

Each flag has an environment variable equivalent, mostly `OXIDE_RELAYER_*`. `oxide-relayer run --help` prints the variable next to its flag.

## User flows

The relayer runs one or more modes, selected with `--modes`. Each mode is one user flow.

### 1. Deposits (`--modes deposits`)

A user sends tokens to a SIPA (Segregated Incoming Payment Address) that a resolver gave them. The SIPA is a CREATE2 address that hides the L2 recipient from L1 observers, and it holds no code until somebody deploys it.

The relayer:

1. Reads the broadcast SIPA parameters from L2 public logs and predicts the L1 addresses,
2. watches those addresses for incoming token balances,
3. deploys the SIPA contract and calls `sweep(token, relayer, subsidyManager)` on it, which moves the deposit into the pool and credits the L2 recipient.

The relayer keeps the deposit fee and the subsidy that the deposit subsidy manager pays for the sweep. It only sweeps for resolvers inside the configured scope (`--resolver-scope`, `--resolver-allowlist`).

Before each sweep the relayer reads every deposit-token `Transfer` into the SIPA and checks each sender, plus the SIPA's recovery address, against the OFAC SDN list it downloads from `--sdn-url` (`OXIDE_RELAYER_SDN_URL`, default: the OFAC Sanctions List Service export) at startup and refreshes daily. Those transfers are read from a window that starts `--funder-lookback-blocks` (`OXIDE_RELAYER_FUNDER_LOOKBACK_BLOCKS`, default 50400, about 7 days) below the highest L1 block that cannot postdate the SIPA's L2 broadcast, and ends at the chain tip, in `--log-scan-window` (`OXIDE_RELAYER_LOG_SCAN_WINDOW`) block requests. The start of the window is fixed at the broadcast, so neither a delayed sweep nor a relayer outage can age the funding out of it. The sender of each deposit is also screened when its `Transfer` is ingested, which blocks a listed sender before a sweep is queued. A match blocks the SIPA for good (the recipient's path is the recovery kit); a failed funder lookup defers the sweep, as does a SIPA with no recorded broadcast block. When Predicate screening is on (`--predicate-*`), the SIPA and recovery addresses must also pass the Predicate policy. The deposits mode does not start while the list cannot be fetched; a failed refresh keeps the previous list and the `oxide.relayer.sdn_list.age` gauge keeps growing.

### 2. Withdrawals (`--modes withdrawals`)

A user burns their L2 balance and asks to be paid on L1. The withdrawal message carries a processor tip and a prover tip, and the enclave signs the withdrawal content.

The relayer:

1. Reads the withdrawal messages, gets the TEE signature for each one from the enclave,
2. groups the profitable ones into a batch (at most 100 items by default),
3. submits the batch through the `OperationExecutor`, which finalizes the withdrawals on the Portal and checks on-chain that the realized reward is not below the `minPayout` the relayer supplied.

The relayer keeps the processor tips plus the subsidy that the withdrawal subsidy manager pays. Batches that do not cover their gas are deferred and re-priced later, unless `--allow-unprofitable` is set. Recipients that fail the Predicate policy are filtered out before batching.

The selected deployment uses its configured withdrawal start checkpoint. A historical deployment uses its saved cursor, or scans from genesis if it has no saved state. If a historical processor cannot start, the current deployment continues to run. The relayer retries the historical processor after 15 seconds, 60 seconds, and 5 minutes. If all four attempts fail, the relayer logs that the deployment is not watched until restart.

During a version cutover, keep the old relayer host active until the new host logs that its historical withdrawal processor started. Then stop the old host manually. The overlap is safe because the portal and outbox prevent a withdrawal from settling twice, but both hosts can do duplicate work during the overlap.

### 3. Early epoch proofs and prover claims (`--modes epoch-proofs`)

A withdrawal can only be finalized once the epoch that contains it is proven. Waiting for the full epoch delays every withdrawal in it.

A partial epoch proof covers the epoch from its first checkpoint to the most recent one, and not the full epoch. The withdrawals in those checkpoints are then finalized before the epoch closes.

The relayer watches the prover tips that accumulate in the current epoch and, when they plus the subsidy cover the proving and `submitEpochProof` cost, asks the configured prover node to prove those checkpoints now. The user gets paid earlier, and the prover the relayer is connected to via `--prover-node-url` becomes the first prover of those checkpoints.

The relayer then automatically claims the prover tips.

### 4. L1 operations (`--modes l1-operations`)

A user needs an L1 call made from a rollup version that no longer has sequencers. This channel exists for withdrawals and refunds out of a frozen portal, but it carries an arbitrary L1 call: the user publishes `(target, payoutToken, l1Calldata)` on the canonical version as an L1 operation broadcast, and a relayer there can execute it without knowing anything about the old version. The relayer never interprets the call — it only prices the payout.

The relayer:

1. Watches the small `L1Operation` public logs of the L2 SIPA broadcaster through the _pending_ L2 head,
2. fetches `(target, payoutToken, l1Calldata)` from the broadcasting transaction, which the node only holds until the transaction finalizes,
3. simulates the call, and executes it through the `OperationExecutor` with its break-even point as `minPayout`.

The `OperationExecutor` transfers the whole resulting `payoutToken` balance to the relayer, and reverts when the payout is below `minPayout`, so a lost race or a garbage broadcast costs the relayer nothing but the simulation.

See [L1 operation broadcast](../../engineering-design-docs/l1_operations.md).

## Recover a relayer that lost its SQLite state

The relayer host's root volume is deleted when the instance terminates, and the SQLite state lives on it. A terminated host, a replaced host, or a corrupt file therefore loses `known_sipas` with its intent payloads, `blocked_sipas`, `sipa_funders`, the pending sweeps and every cursor. Read this before you replace a relayer host.

**What a fresh store recovers.** `SIPASyncer` bootstraps at the proven L2 tip rather than replaying the broadcast log, because the node prunes the public call arguments that carry the intent payload. Every SIPA broadcast after the bootstrap is rediscovered, screened from scratch, and swept as usual.

**What a fresh store does not recover.** A SIPA broadcast before the bootstrap is never rediscovered. Its deposit stops moving. The funds are not lost: the recipient reaches them through the recovery kit, which needs no relayer. There is no source to rebuild those rows from, so do not write a procedure that pretends otherwise. Treat every affected deposit as an escalation to the recipient's recovery path.

**What losing `blocked_sipas` does not cost.** The screen is the control, not the block list. A rediscovered SIPA is screened again against the current OFAC SDN list, so a sanctioned one is blocked again. A SIPA that is never rediscovered is never swept. Neither path sweeps an unscreened SIPA.

To keep the loss to zero, snapshot the volume before you replace a host, and restore the snapshot onto the new host. An untested snapshot is not a recovery source. Restore one into a test host and start the relayer against it before you rely on it.

### Repair a store that holds no broadcast block

A store written before the funder screen anchored at the broadcast holds no `broadcast_l1_block` for any SIPA. The screen refuses every one of them as unscreenable, the `oxide-relayer-sipa-unscreenable-<env>` alarm fires, and no sweep moves. This is the intended state: the old value is an observation-time anchor, which reads a window that can start after the funding.

Repair it by writing an anchor that is at or below the true broadcast block of every affected SIPA, and by clearing the screen cursor so the widened window is read rather than skipped.

CAUTION: Do not derive the anchor from `created_at`. That column holds the time the row was written, not the time of the broadcast. A relayer that was down for longer than the lookback writes a row whose `created_at` postdates the funding, and an anchor derived from it starts the window after the funding transfer. The sweep then proceeds without screening that funder.

CAUTION: Stop the relayer first. A running relayer writes the rows you are editing.

1. Stop the unit on the affected version's host.

   ```bash
   aws ssm start-session --target <relayer host instance id>
   sudo systemctl stop oxide-relayer.service
   ```

2. Read the oldest affected L2 broadcast block. `l2_log_id` is `<l2 block>:<l2 tx hash>:<index>`, written from the broadcast event itself, so it cannot postdate the broadcast.

   ```sql
   SELECT MIN(CAST(substr(l2_log_id, 1, instr(l2_log_id, ':') - 1) AS INTEGER))
     FROM known_sipas
    WHERE broadcast_l1_block IS NULL;
   ```

3. Convert that L2 block to a safe L1 anchor. Read the L2 block's timestamp from the Aztec node; the relayer reads the same value as `header.globalVariables.timestamp`. Then take the highest L1 block at or below that timestamp, and subtract `--funder-lookback-blocks` as a margin. This is the calculation `broadcastAnchorL1Block` makes at run time, with a margin added. Any block at or below the true broadcast block is safe: too low costs one longer scan, too high can miss the funding.

   Confirm the block you chose is at or below the timestamp before you write it.

   ```bash
   cast block <candidate anchor> --field timestamp --rpc-url "$OXIDE_RELAYER_L1_RPC_URL"
   ```

4. Write the anchor and clear the cursor.

   ```sql
   UPDATE known_sipas
      SET broadcast_l1_block = '<safe anchor>', screened_through_l1_block = NULL
    WHERE broadcast_l1_block IS NULL;
   ```

5. Start the unit, then confirm that `oxide-relayer-sipa-unscreenable-<env>` returns to OK and that sweeps resume on the relayer dashboard.

## L1 submission batches

All modes share one L1 signer and one application-wide submission batcher. A batch is a collection queued L1 operations. The relayer sends prioritizes retries first, SIPA sweeps second, and all other operations last. It broadcasts every transaction in the batch before it waits for the entire batch to settle.

No new batch can broadcast while a transaction of the active batch can still land. On a network with Flashbots Protect a transaction is dead when the relay reports it terminal or the configured block range has passed. On a network without Protect nothing drops a transaction and a local expiry does not kill it, so the batch holds until the chain consumes every nonce the batch sent. A transaction the network never mines therefore holds the relayer's L1 work until an operator restarts the relayer. After a Protect window the relayer resets its cached nonce before the next batch, because a dropped transaction frees its nonce; after a public-mempool batch the cached nonce already points past the consumed ones. This bounds a nonce gap caused by a rejected transaction without reducing a deposit batch to one transaction at a time, and it stops a poll from re-queuing work whose transaction is still pending.

Mainnet submits through Flashbots Protect. Sepolia submits through the read RPC: a scan of its blocks found only locally built blocks, so a private submission is not included there. The block window sets the local expiry on both chains.

### Priority fee floor

A quiet chain prices the priority fee near zero, and no builder includes a transaction that tips that little. The relayer therefore applies a floor to the tip it computes. A market tip above the floor still wins. Set the floor with `--l1-min-priority-fee-gwei` (`OXIDE_RELAYER_L1_MIN_PRIORITY_FEE_GWEI`).

The default floor is 0.1 gwei, which suits mainnet: mainnet blocks include a small tip, and a larger floor raises the payout every action must return for no gain in inclusion. Sepolia submits to its public mempool, where local builders order by tip, so a deploy to a Sepolia chain sets the floor to 1 gwei unless the environment already gives a value. A relayer you start by hand against Sepolia gets the 0.1 gwei default, so set the variable yourself.

The floor raises `maxFeePerGas` by the same amount, and every mode prices its payout floor against `maxFeePerGas`, so a larger floor also raises the payout each action must return before the relayer submits it.

## Economic model

The relayer pays for gas in ETH and gets paid in DAI, a USD-pegged 18-decimal token.

### Deposits, Withdrawals, L1 Operations

An EIP-1559 transaction can never cost more than `gasLimit * maxFeePerGas`.
The relayer therefore knows the worst-case cost of a transaction before it signs it.

The gas limit is estimated using `eth_estimateGas`.
Then based on that we can compute the minimum USD payoud as `minPayout = weiToUSD(gasLimit * maxFeePerGas)` (Chainlink ETH/USD feed is used for this conversion).

Then in the case of withdrawals we use `OperationExecutor` contract that gurantees that the tx reverts if the min payout is not obtained.
On mainnet this is then used along with Flashbots Protect, which the relayer submits through, and which drops reverting transactions to guarantee that a relayer doesn't turn a loss.

In the case of deposits we don't need to use `OperationExecutor` because we know the tip we will use ahead of time and in case someone frontruns us in relaying the deposit the tx will revert.
In the case of withdrawals or L1 operations we don't have this guarantee of knowing total tips ahead of time becuase some of the withdrawals the relayer put into the batch might have already been relayed before and hence we will receive no tip from them.

### Early EpochProofs

In the case of early epoch proofs the spend happens before the relayer can be paid.
A partial epoch proof costs off-chain compute, and the prover claim that pays for it is a later, separate transaction.
There is no on-chain `minPayout` that can make that spend conditional, so the relayer starts a partial epoch proof only when the accumulated prover tips plus the subsidy cover the gas of the claim transaction, the modelled proving cost per checkpoint (`--early-proof-proving-cost-per-checkpoint`), `--early-proof-min-profit`, and a profit margin (`--early-proof-min-profit-margin-bps`).
The margin covers what can change after that decision: L1 gas can get more expensive before the claim transaction is sent, and another prover can advance the proven tip to those checkpoints first, in which case the relayer paid for compute it will never be recorded as first prover for.

The prover claim batch itself is priced the same way as every other batch: tips plus subsidy against `gasLimit * maxFeePerGas`, quoted with one gas price for the whole selection, with the lowest-tip claim dropped until the batch clears the floor.
