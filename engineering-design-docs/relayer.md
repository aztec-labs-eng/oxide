# Relayer

> **Do not change this document with an AI agent.** Only humans write this file.

The purpose of the relayer is to complete actions on L1 on behalf of users so that they do not need to own ETH for gas.

The relayer is a long-running process that looks for operations to execute.
Anyone can publicly emit these operations on the `Broadcaster` contract deployed on Aztec L2.

An L1 operation consists of:
- `target` - the Ethereum address of the contract to call
- `calldata` - the calldata used to invoke a function on `target`
- `payout_token` - the Ethereum address of the ERC20 contract used to pay the relayer
- `condition` - a condition that determines when the operation is ready to execute

Condition kinds:

| Kind | Fires when |
| --- | --- |
| `Immediate` | at discovery |
| `Balance` | a token balance reaches a recipient |
| `BroadcastBlockProven` | the L2 block carrying the broadcast is proven |

The `Immediate` condition is used when an operation can be executed on Ethereum immediately.
The `Balance` condition means that an operation can be executed only when the `recipient` address receives the `token` (both `recipient` and `token` are specified in the `Condition` struct).
The `BroadcastBlockProven` condition means that an operation can be executed only when the Aztec block that includes the L2 transaction (tx) that emitted the operation is proven on L1.

This need for a `Condition`, together with our wish to broadcast L1 operations on Aztec L2, is why ERC4337 relayers are not practical for zk.money:
- We use the `Balance` condition to relay a SIPA that has not yet been funded at the time of broadcasting.
- We use the `BroadcastBlockProven` condition to process a withdrawal (a withdrawal can be processed once the corresponding L2 to L1 message is in the `Outbox` on L1, which happens when the L2 block is proven on L1).

We want to broadcast on Aztec L2 because we commonly send a private log with information about the operation to an L2 recipient, who then uses it for discovery (e.g. it can inform the L2 recipient about a deposit to Aztec).

Other than this, the relayer behaves just like an ERC4337 relayer: it is not trusted and it is profit-motivated.
It simulates an operation and submits it on L1 only if it is profitable to do so.

There will be multiple relayers in competition with each other.
Hence we do not need to worry about relaying liveness, and a relayer can treat each operation as an ephemeral piece of data: if the operation is dropped from its db/memory for whatever reason, a different relayer will relay it.

Given this competition, and given that relaying is permissionless, the relayer needs to protect itself against reverts.
This is achieved by:
- relaying the operations via an `OperationExecutor` contract that, at the end of execution, checks that the amount of `payoutToken` received is enough to cover the gas cost (called `_minPayout` in the contract; a price feed between `payoutToken` and `ETH` is needed for the conversion),
- setting a max gas price for the transaction that guarantees we do not pay more than `_minPayout` worth of ETH for gas,
- submitting the transaction via the Flashbots Protect RPC so that the relayer does not pay for reverts and is protected against frontrunning by MEV searcher bots that constantly scan the public Ethereum mempool.

The relayer first gets the fee settings for submission. It quotes the operation with a zero minimum payout and the intended maximum gas price so that the quote includes a gas-price-dependent subsidy. It then estimates gas with the quoted payout as the minimum and the same fee settings. The L1 `Pool.processWithdrawals` function catches a failed inner Portal call, so an under-gassed call can return successfully without processing a refund. A zero minimum can thus produce an estimate for that no-op path. If the payout falls below the quote before estimation, the relayer defers the operation and quotes it again. The submitted minimum remains the gas-cost floor.

Since broadcasting happens via an L2 tx that must pay Fee Juice, relayers are protected against DoS attacks.

## Broadcaster.nr

Anyone can call the `broadcast` function on the `Broadcaster` contract with `(target, payoutToken, calldata, condition)`.
The function has multiple versions for different calldata sizes.
Every variant calls a public function with the data, but the public function never declares the arguments or emits them. Instead, it emits the smallest possible public log to signal that a broadcast happened.

This gives us very cheap temporary data availability: between a transaction being checkpointed and finalized, the node makes the tx object available and its public logs are observable at the same time.
So a relayer can listen for the small public logs and, when it finds one, fetch the tx object from the node and read the public function calldata that contains the operation's data.
After the tx is finalized, the tx object is dropped from the node's mempool and the data is no longer available, so as long as relayers poll these events fast enough, the availability is sufficient.
None of the calldata makes it to Ethereum blobs.

## Sanctions screening

The relayer supports screening of the addresses touched by the L1 operation.

This is achieved by simulating the operation with `eth_simulateV1` and then loading the ERC20 `Transfer` events from the simulation.
Then we screen the contract address that emitted each event, the `from` and `to` of each event, and the `payoutToken` and `target` of the operation.

These addresses are screened against the OFAC SDN list, and then against Predicate when configured.

On a match, the relayer drops the operation.
