# Oxide Relayer

The purpose of oxide relayer is to finish actions on L1 on behalf of users without them needing to own ETH for gas.

Users pay the relayer in the token that moves, or the relayer gets paid by a subsidy manager. The relayer prices each action against the L1 gas cost and only submits the ones that pay for themselves. Every flow is permissionless: nobody has to trust the relayer, and the relayer does not have to trust the data it reads.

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
3. submits the batch through the `OperationExecutor`, which finalizes the withdrawals on the Portal and checks on-chain that the realized reward is not below the floor the relayer supplied.

The relayer keeps the processor tips plus the subsidy that the withdrawal subsidy manager pays. Batches that do not cover their gas are deferred and re-priced later, unless `--allow-unprofitable` is set. Recipients that fail the Predicate policy are filtered out before batching.

### 3. Early epoch proofs (`--modes withdrawals` with `--prover-node-url`)

A withdrawal can only be finalized once the epoch that contains it is proven. Waiting for the full epoch delays every withdrawal in it.

The relayer watches the accumulating prover tips of the current epoch prefix and, when they plus the subsidy cover the proving and `submitEpochProof` cost, asks the configured prover node to prove that prefix now. The user gets paid earlier, and the relayer collects the prover claim reward.

This runs inside the withdrawals mode. Without `--prover-node-url` the relayer does not start it and withdrawals wait for the normal epoch proof.

### 4. L1 operations (`--modes l1-operations`)

A user needs an L1 call made from a rollup version that no longer has sequencers. This channel exists for withdrawals and refunds out of a frozen portal, but it carries an arbitrary L1 call: the user publishes `(target, payoutToken, l1Calldata)` on the canonical version as an L1 operation broadcast, and a relayer there can execute it without knowing anything about the old version. The relayer never interprets the call — it only prices the payout.

The relayer:

1. Watches the small `L1Operation` public logs of the L2 SIPA broadcaster through the *pending* L2 head,
2. fetches `(target, payoutToken, l1Calldata)` from the broadcasting transaction, which the node only holds until the transaction finalizes,
3. simulates the call, and executes it through the `OperationExecutor` with its break-even point as `minPayout`.

The `OperationExecutor` transfers the whole resulting `payoutToken` balance to the relayer, and reverts when the payout is below `minPayout`, so a lost race or a garbage broadcast costs the relayer nothing but the simulation.

See [L1 operation broadcast](../../engineering-design-docs/l1_operations.md).

## Operation

The relayer is a single long-running process. It reads the contract deployment addresses from the deployment env manifest (`--deployment-env-manifest`, `--version`), keeps its cursors, pending work, and in-flight L1 transactions in SQLite (`--sqlite-path`), and resumes monitoring of unconfirmed transactions after a restart.

`--disable-submission` is the kill switch: the relayer still syncs and persists everything, but it loads no signer and broadcasts no L1 transaction.

Run `oxide-relayer run --help` for the full option list.

