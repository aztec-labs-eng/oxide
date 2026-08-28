# Oxide Relayer

The purpose of oxide relayer is to finish actions on L1 on behalf of users without them needing to own ETH for gas.

Users pay the relayer in USD (DAI stablecoin).
The relayer prices each action against the L1 gas cost and only submits the ones that pay for themselves. Every flow is permissionless: nobody has to trust the relayer, and the relayer does not have to trust the data it reads.

The relayer is a single long-running process.
It reads the contract deployment addresses from the deployment env manifest (`--deployment-env-manifest`, `--version`) and keeps its cursors and pending work in SQLite (`--sqlite-path`).

Run `oxide-relayer run --help` for the full option list.

## How to run it

The relayer needs an L1 RPC, an Aztec node, the deployment env manifest with the version to serve, a funded L1 signer, and a writable path for its SQLite state:

```bash
oxide-relayer run \
  --deployment-env-manifest https://<oxide-deployment-env-manifest>/prod.json \
  --version v4 \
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
3. deploys the SIPA and calls `sweep(token, relayer, subsidyManager)`, which routes the deposit through `DepositGateway`.

The relayer keeps the deposit fee and the subsidy that the deposit subsidy manager pays for the sweep. It only sweeps for resolvers inside the configured scope (`--resolver-scope`, `--resolver-allowlist`), and, when sanctions screening is on, only when the SIPA and recovery addresses pass the Predicate policy.

See [SIPA design](../../engineering-design-docs/sipa.md).

### 2. Withdrawals (`--modes withdrawals`)

A user burns their L2 balance and asks to be paid on L1. The withdrawal message commits an executor, a user payload hash, and a prover tip. The enclave signs the withdrawal content.

The relayer:

1. Reads each withdrawal message and gets its TEE signature from the enclave,
2. resolves the committed payload and skips a withdrawal if it is unavailable,
3. submits one Portal call through `OperationExecutor`, which enforces the realized minimum payout.

The plain executor pays the committed relayer tip and an optional configured subsidy. The relayer prices each withdrawal before submission. It defers an unprofitable withdrawal unless `--allow-unprofitable` is set. The relayer screens recipients and executors with the Predicate policy.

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

The `OperationExecutor` transfers only the payout-token balance increase to the relayer. Existing token donations remain in the wrapper. The call reverts when the increase is below `minPayout`. The wrapper also blocks re-entry during its target call. A lost race or a garbage broadcast then costs the relayer only the simulation when private submission drops reverts.

See [L1 operation broadcast](../../engineering-design-docs/l1_operations.md).

## L1 submission batches

All modes share one L1 signer and one application-wide submission batcher. A batch is a collection queued L1 operations. The relayer sends prioritizes retries first, SIPA sweeps second, and all other operations last. It broadcasts every transaction in the batch before it waits for the entire batch to settle.

On a network with Flashbots Protect, no new batch can broadcast until the active batch is terminal or its configured block range has expired. The relayer then resets its cached nonce before the next batch. This bounds a nonce gap caused by a rejected private transaction without reducing a deposit batch to one transaction at a time.

## Economic model

The relayer pays for gas in ETH and gets paid in DAI, a USD-pegged 18-decimal token.

### Deposits, Withdrawals, L1 Operations

An EIP-1559 transaction cannot cost more than `gasLimit * maxFeePerGas`.
The relayer therefore knows the maximum transaction cost before it signs.

The relayer estimates the gas limit with `eth_estimateGas`.
It calculates `minPayout = weiToUSD(gasLimit * maxFeePerGas)` with the Chainlink ETH/USD feed.

The committed withdrawal executor controls its payout. The canonical plain executor pays the configured relayer tip and an optional bounded subsidy.
`OperationExecutor` measures that payout and enforces `minPayout`. The relayer simulates the exact call before submission.
Flashbots Protect can drop a reverted transaction.

Deposits do not use `OperationExecutor`. The relayer knows their reward before submission, and a lost race reverts the deposit transaction.
L1 operations do not promise a payout before their target call succeeds. The `OperationExecutor` protects those calls with a minimum payout.

### Early EpochProofs

In the case of early epoch proofs the spend happens before the relayer can be paid.
A partial epoch proof costs off-chain compute, and the prover claim that pays for it is a later, separate transaction.
There is no on-chain `minPayout` that can make that spend conditional, so the relayer starts a partial epoch proof only when the accumulated prover tips plus the subsidy cover the gas of the claim transaction, the modelled proving cost per checkpoint (`--early-proof-proving-cost-per-checkpoint`), `--early-proof-min-profit`, and a profit margin (`--early-proof-min-profit-margin-bps`).
The margin covers what can change after that decision: L1 gas can get more expensive before the claim transaction is sent, and another prover can advance the proven tip to those checkpoints first, in which case the relayer paid for compute it will never be recorded as first prover for.

The prover claim batch itself is priced the same way as every other batch: tips plus subsidy against `gasLimit * maxFeePerGas`, quoted with one gas price for the whole selection, with the lowest-tip claim dropped until the batch clears the floor.

## Legacy withdrawal recovery

The new relayer quarantines old withdrawal rows in `withdrawal_jobs_legacy_v1`. It never submits these rows through the new executor path.

Stop the old relayer before recovery. Back up its SQLite database.

Export the pending record identifiers:

```sh
oxide-relayer recovery export-legacy-withdrawals \
  --sqlite-path /data/oxide-relayer.sqlite3 \
  --format json
```

Use the pinned pre-cutover release and its original deployment configuration. Finalize each exported transaction hash and withdrawal index against the old Portal and Pool.

Check that each old L2-to-L1 message is consumed. Keep the database backup and legacy table until every record is closed.
