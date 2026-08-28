# L1 Operation Broadcast

## Problem

When a portal freezes and its rollup version is no longer canonical, its refund transactions still need someone to submit them on L1. But a non canonical rollup might not have sequencers anymore, so users can't publish the proofs necessary to execute the refund transactions on the rollup version they're trying to get refunds from. They need to publish the proof for a relayer to pick up on the current canonical version of the rollup, which is the only one guaranteed to have liveness. But relayers are specific to versions, for example, when migrating to v4 to v5, you need to refund v4 notes but there are no sequencers on v4. And if you publish your refund on the currently alive v5 rollup, then a v5 relayer needs to understand v4 refunds. That doesn't scale well, when we have many versions, since a newer relayer needs to know details about how to execute stuff on all previous versions.

As a solution to this problem, we introduce a new concept, L1 operation broadcast. The L1 operation broadcast is a permissionless channel that hands an arbitrary, profitable L1 call to relayers running in the current canonical version. It exists to get previous frozen withdrawals executed, but carrying them as arbitrary l1 operations to avoid having newer versions be aware of pasts versions interfaces or details.

## The channel

Anyone can call a broadcast function on the L2 SIPA broadcaster contract with `(target, payoutToken, l1Calldata)`. There are multiple variants of the broadcast function with different calldata sizes (16KB, 32KB, 64KB, 128KB) since arguments have to be fixed length. This broadcast function calls a public function with the tuple, who never declares the arguments or emits them. Instead, the public function just emits a public log as small as possible to notify that the broadcast happens.

This allows us to have very cheap temporary data availability, because in the meantime between a transaction being checkpointed and finalized, the TX object is made available by the node and its public logs are observable at the same time. So we can make a relayer listen to the small public logs, and when it finds the log, fetch the tx object from the node and get the public function calldata that contains `(target, payoutToken, l1Calldata)`. After the tx is finalized the tx object is dropped from the node's mempool and the data is no longer available, so as long as the relayers poll these events fast enough, the availability should be enough. None of the calldata makes it to ethereum blobs.

This was driven by the need to cheaply publish refund proofs (honk).

## OperationExecutor

`OperationExecutor` is a generic, permissionless L1 wrapper. It does not know Portal interfaces, withdrawal formats, or operation meaning. Any caller supplies `target`, opaque calldata, `payoutToken`, and `minPayout`.

The wrapper performs these steps in one transaction:

1. It records its payout-token balance.
2. It calls `target` with the supplied calldata.
3. It measures the payout-token balance increase.
4. It requires the increase to meet `minPayout`.
5. It transfers only the increase to `msg.sender`.

The wrapper reverts when the target reverts. It also reverts when the increase is below the floor. Ethereum reverts all preceding state changes in both cases.

The wrapper uses a reentrancy guard. A target cannot enter `execute` again before the current call finishes.

Pre-existing payout-token balances do not count as a payout. Donations remain in the wrapper. They cannot meet a later caller's floor or transfer to that caller.

Relayers set `minPayout` to the break-even payout for their submitted transaction. A lost race or reduced payout then reverts. A private transaction service can drop that revert before inclusion. This service is an economic dependency. It is not a protocol permission check.

Do not add a `PortalOperationExecutor`. It would duplicate this wrapper. It would also confuse the generic wrapper with a committed withdrawal executor.

`OperationExecutor` is the outer paid-call wrapper. `IWithdrawalExecutor` is the inner contract that a withdrawal message commits.

For a plain withdrawal, `OperationExecutor` calls the Portal. The Portal then calls `PlainWithdrawalExecutor` with the committed user payload.

## Trust model

- A broadcast is unauthenticated data, so relayers need to make sure they'll break even by relaying the l1 operation.
- Spam is bounded: a garbage operation costs a relayer one `eth_call` per retry, capped by its retry budget, while costing real fee juice to senders.
- The payout token is broadcaster-chosen; correctly valuing it is relayer-side policy.
- The wrapper does not authenticate the target or its calldata. Relayer admission policy decides which broadcasts to submit.
