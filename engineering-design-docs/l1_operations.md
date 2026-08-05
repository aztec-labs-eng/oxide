# L1 Operation Broadcast

## Problem

When a portal freezes and its rollup version is no longer canonical, its refund transactions still need someone to submit them on L1. But a non canonical rollup might not have sequencers anymore, so users can't publish the proofs necessary to execute the refund transactions on the rollup version they're trying to get refunds from. They need to publish the proof for a relayer to pick up on the current canonical version of the rollup, which is the only one guaranteed to have liveness. But relayers are specific to versions, for example, when migrating to v4 to v5, you need to refund v4 notes but there are no sequencers on v4. And if you publish your refund on the currently alive v5 rollup, then a v5 relayer needs to understand v4 refunds. That doesn't scale well, when we have many versions, since a newer relayer needs to know details about how to execute stuff on all previous versions.

As a solution to this problem, we introduce a new concept, L1 operation broadcast. The L1 operation broadcast is a permissionless channel that hands an arbitrary, profitable L1 call to relayers running in the current canonical version. It exists to get previous frozen withdrawals executed, but carrying them as arbitrary l1 operations to avoid having newer versions be aware of pasts versions interfaces or details.

## The channel

Anyone can call a broadcast function on the L2 SIPA broadcaster contract with `(target, payoutToken, l1Calldata)`. There are multiple variants of the broadcast function with different calldata sizes (16KB, 32KB, 64KB, 128KB) since arguments have to be fixed length. This broadcast function calls a public function with the tuple, who never declares the arguments or emits them. Instead, the public function just emits a public log as small as possible to notify that the broadcast happens.

This allows us to have very cheap temporary data availability, because in the meantime between a transaction being checkpointed and finalized, the TX object is made available by the node and its public logs are observable at the same time. So we can make a relayer listen to the small public logs, and when it finds the log, fetch the tx object from the node and get the public function calldata that contains `(target, payoutToken, l1Calldata)`. After the tx is finalized the tx object is dropped from the node's mempool and the data is no longer available, so as long as the relayers poll these events fast enough, the availability should be enough. None of the calldata makes it to ethereum blobs.

This was driven by the need to cheaply publish refund proofs (honk).

## OperationExecutor

Relayers execute operations through the `OperationExecutor`, a small permissionless L1 contract: it calls `target` with the calldata, requires its resulting `payoutToken` balance to be at least the relayer-supplied `minPayout`, and transfers the full balance to `msg.sender`. The deployed relayer pins `minPayout = 1`: any positive payout satisfies it, and an operation that would pay nothing — a lost race, a drained reward source — reverts instead of landing. The relayer does not value the payout token; the system's economics (tips plus funded subsidy managers) make any paying operation worth executing. Submission through Flashbots Protect (`--submission-rpc-url`) is the deployed mechanism, so the reverting tx is dropped by the relay and never paid for. With `--allow-unprofitable` the relayer pins `minPayout = 0` so zero-payout operations (migration flows) still execute.

## Trust model

- A broadcast is unauthenticated data; the executor's `minPayout` assertion is what protects the relayer from executing unpaid.
- Spam is bounded: a garbage operation costs a relayer one `eth_estimateGas` per retry, capped by its retry budget, while costing real fee juice to senders.
- The payout token is broadcaster-chosen; the relayer never values it — it only requires the payout to be positive.
