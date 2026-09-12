# Relayer

> **Do not change this document with an AI agent.** Only humans write this file.

The purpose of the relayer is to finish actions on L1 on behalf of users without them needing to own ETH for gas.

Relayer is a long-running process that is looking for operations to be executed and that are publicly emitted by anyone on the `Broadcaster` contract deployed on Aztec L2.

The data constituting L1 operation are:
- `target` - Ethereum address of the contract that is to be called
- `calldata` - The calldata to be used to invoke a function on the `target`
- `payout_token` - Ethereum address of the ERC20 contract that is used to pay the relayer
- `condition` - A condition that determines whether a given operation is ready to be executed

Condition kinds:

| Kind | Fires when |
| --- | --- |
| `Immediate` | at discovery |
| `Balance` | a token balance reaches a recipient |
| `BroadcastBlockProven` | the L2 block carrying the broadcast is proven |


`Immediate` condition is used when a given operation can be immediately executed on Ethereum.
`Balance` condition means that a given operation can be executed only when a given `recipient` address receives a `token` (both `recipient` and `token` are specified in the `Condition` struct).
`BroadcastBlockProven` condition implies that a given operation can be executed only when an Aztec block in which the L2 transaction (tx) that emitted the operation was included is proven on L1.

This need for `Condition` along with us wanting to use Aztec L2 for broadcasting the L1 operations is the reason why it's not practical to use ERC4337 relayers for the purposes of zk.money:
- We use `Balance` condition when relaying a SIPA that has not yet been funded at the time of broadcasting.
- We use `BroadcastBlockProven` condition to process a withdrawal (withdrawal is available to process once the corresponding L2 to L1 message is in the `Outbox` on L1 which is when a given L2 block is proven on L1).

We want to use Aztec L2 to broadcast because we are commonly sending a private log to some L2 recipient with an information about a given operation that is then used by the L2 recipient for discovery purposes (e.g. it can inform the L2 recipient about a deposit to Aztec).

Other than this the relayer behaves just like ERC4337 relayer - the relayer is not trusted and it's profit motivated.
It simulates a given operation and decides to submit it on L1 only if it's profitable to do so.

There will be multiple relayers that are in competition with each other.
Hence we don't need to worry about relaying liveness and the relayer can treat individual operations as ephemeral piece of data
that if it gets dropped from his db/memory for whatever reason will be relayed by a different relayer.

Given this competition and given that relaying is permissionless the relayer needs to protect himself against reverts.
This is achieved by:
- Relaying the operations via an `OperationExecutor` contract that at the end of executions checks if the amount of funds received in `payoutToken` is enough to cover the gas cost (called `_minPayout` in the contract, a price feed between `payoutToken` and `ETH` is needed for the conversion),
- setting a max gas price of a transaction that guarantees that we don't pay more than `_minPayout` worth of ETH for the transaction gas,
- submitting the transaction via Flashbots Protect RPC in order for the relayer to not need to pay for reverts and to protect himself against frontrunning by MEV searcher bots that are always scanning the public Ethereum mempool.

Since broadcasting happens via an L2 tx that needs to pays Fee Juice the relayers are protected against DoS attacks.

## Broadcaster.nr

Anyone can call a `broadcast` function on the `Broadcaster` contract with `(target, payoutToken, calldata, condition)`.
The function has multiple versions for different calldata sizes.
Every variant calls a public function with the data but the public function never declares the arguments or emits them. Instead, the public function just emits a public log as small as possible to notify that the broadcast happens.

This allows us to have very cheap temporary data availability, because in the meantime between a transaction being checkpointed and finalized, the TX object is made available by the node and its public logs are observable at the same time.
So we can make a relayer listen to the small public logs, and when it finds the log, fetch the tx object from the node and get the public function calldata that contains the operation's data.
After the tx is finalized the tx object is dropped from the node's mempool and the data is no longer available, so as long as the relayers poll these events fast enough, the availability should be enough.
None of the calldata makes it to ethereum blobs.

## Sanctions screening

The relayer supports screening of touched address by the L1 operation.

This is achieved by simulating the operation with `eth_simulateV1` and then loading the ERC20 `Transfer` events from the simulation.
Then we screen the contract address that emitted each event, and `from` and `to` of the event along with `payoutToken` and `target` of the operation.

These addresses are screened against the OFAC SDN list and then Predicate when configured.

On a match, the relayer drops the operation.
