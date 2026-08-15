# Oxide Relayer

The purpose of oxide relayer is to finish actions on L1 on behalf of users without them needing to own ETH for gas.

Users pay the relayer in USD (DAI stablecoin).
The relayer prices each action against the L1 gas cost and only submits the ones that pay for themselves. Every flow is permissionless: nobody has to trust the relayer, and the relayer does not have to trust the data it reads.

The relayer is a single long-running process.
It reads the contract deployment addresses from the deployment env manifest (`--deployment-env-manifest`, `--version`) and keeps its cursors and pending work in SQLite (`--sqlite-path`). In-flight L1 transactions are not persisted: on mainnet the relayer waits one relay drop window at startup, so every pre-restart transaction is terminal, and then reads each operation's outcome from the chain.

Run `oxide-relayer run --help` for the full option list.

## How to run it

The relayer needs an L1 RPC, an Aztec node, the deployment env manifest with the version to serve, a funded L1 signer, and a writable path for its SQLite state:

```bash
oxide-relayer run \
  --deployment-env-manifest https://<oxide-deployment-env-manifest>/prod.json \
  --version v4 \
  --l1-rpc https://<ethereum-rpc> \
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

The relayer keeps the deposit fee and the subsidy that the deposit subsidy manager pays for the sweep. It only sweeps for resolvers inside the configured scope (`--resolver-scope`, `--resolver-allowlist`), and, when sanctions screening is on, only when the SIPA and recovery addresses pass the Predicate policy.

See [SIPA design](../../engineering-design-docs/sipa.md).

### 2. Withdrawals (`--modes withdrawals`)

A user burns their L2 balance and asks to be paid on L1. The withdrawal message carries a processor tip and a prover tip, and the enclave signs the withdrawal content.

The relayer:

1. Reads the withdrawal messages, gets the TEE signature for each one from the enclave,
2. groups the profitable ones into a batch (at most 100 items by default),
3. submits the batch through the `OperationExecutor`, which finalizes the withdrawals on the Portal and checks on-chain that the realized reward is not below the `minPayout` the relayer supplied.

The relayer keeps the processor tips plus the subsidy that the withdrawal subsidy manager pays. Batches that do not cover their gas are deferred and re-priced later, unless `--allow-unprofitable` is set. Recipients that fail the Predicate policy are filtered out before batching.

### 3. Early epoch proofs (`--modes withdrawals` with `--prover-node-url`)

A withdrawal can only be finalized once the epoch that contains it is proven. Waiting for the full epoch delays every withdrawal in it.

A partial epoch proof covers the epoch from its first checkpoint to the most recent one, and not the full epoch. The withdrawals in those checkpoints are then finalized before the epoch closes.

The relayer watches the prover tips that accumulate in the current epoch and, when they plus the subsidy cover the proving and `submitEpochProof` cost, asks the configured prover node to prove those checkpoints now. The user gets paid earlier, and the relayer collects the prover claim reward.

This runs inside the withdrawals mode. Without `--prover-node-url` the relayer does not start it and withdrawals wait for the normal epoch proof.

### 4. L1 operations (`--modes l1-operations`)

A user needs an L1 call made from a rollup version that no longer has sequencers. This channel exists for withdrawals and refunds out of a frozen portal, but it carries an arbitrary L1 call: the user publishes `(target, payoutToken, l1Calldata)` on the canonical version as an L1 operation broadcast, and a relayer there can execute it without knowing anything about the old version. The relayer never interprets the call — it only prices the payout.

The relayer:

1. Watches the small `L1Operation` public logs of the L2 SIPA broadcaster through the _pending_ L2 head,
2. fetches `(target, payoutToken, l1Calldata)` from the broadcasting transaction, which the node only holds until the transaction finalizes,
3. simulates the call, and executes it through the `OperationExecutor` with its break-even point as `minPayout`.

The `OperationExecutor` transfers the whole resulting `payoutToken` balance to the relayer, and reverts when the payout is below `minPayout`, so a lost race or a garbage broadcast costs the relayer nothing but the simulation.

See [L1 operation broadcast](../../engineering-design-docs/l1_operations.md).

## Economic model

The relayer pays for gas in ETH and gets paid in DAI, a USD-pegged 18-decimal token.

### Deposits, Withdrawals, L1 Operations

An EIP-1559 transaction can never cost more than `gasLimit * maxFeePerGas`.
The relayer therefore knows the worst-case cost of a transaction before it signs it.

The gas limit is estimated using `eth_estimateGas`.
Then based on that we can compute the minimum USD payoud as `minPayout = weiToUSD(gasLimit * maxFeePerGas)` (Chainlink ETH/USD feed is used for this conversion).

Then in the case of withdrawals we use `OperationExecutor` contract that gurantees that the tx reverts if the min payout is not obtained.
This is then used along with Flasbots protect that drops reverting transactions to guarantee that a relayer doesn't turn a loss.

In the case of deposits we don't need to use `OperationExecutor` because we know the tip we will use ahead of time and in case someone frontruns us in relaying the deposit the tx will revert.
In the case of withdrawals or L1 operations we don't have this guarantee of knowing total tips ahead of time becuase some of the withdrawals the relayer put into the batch might have already been relayed before and hence we will receive no tip from them.

### Early EpochProofs

In the case of early epoch proofs the spend happens before the relayer can be paid.
A partial epoch proof costs off-chain compute, and the prover claim that pays for it is a later, separate transaction.
There is no on-chain `minPayout` that can make that spend conditional, so the relayer starts a partial epoch proof only when the accumulated prover tips plus the subsidy cover the gas of the claim transaction, the modelled proving cost per checkpoint (`--early-proof-proving-cost-per-checkpoint`), `--early-proof-min-profit`, and a profit margin (`--early-proof-min-profit-margin-bps`).
The margin covers what can change after that decision: L1 gas can get more expensive before the claim transaction is sent, and another prover can advance the proven tip to those checkpoints first, in which case the relayer paid for compute it will never be recorded as first prover for.

The prover claim batch itself is priced the same way as every other batch: tips plus subsidy against `gasLimit * maxFeePerGas`, quoted with one gas price for the whole selection, with the lowest-tip claim dropped until the batch clears the floor.

