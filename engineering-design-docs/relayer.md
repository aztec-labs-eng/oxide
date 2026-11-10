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
| `MessageInOutbox` | the L2 to L1 message of the broadcast's own tx is in the `Outbox` |

The `Immediate` condition is used when an operation can be executed on Ethereum immediately.
The `Balance` condition means that an operation can be executed only when the `recipient` address receives the `token` (both `recipient` and `token` are specified in the `Condition` struct).
The `MessageInOutbox` condition means that an operation can be executed only when the L2 to L1 message emitted by the same L2 transaction (tx) as the operation has an `Outbox` membership witness.

This need for a `Condition`, together with our wish to broadcast L1 operations on Aztec L2, is why ERC4337 relayers are not practical for zk.money:
- We use the `Balance` condition to relay a SIPA that has not yet been funded at the time of broadcasting.
- We use the `MessageInOutbox` condition to process a withdrawal.

We want to broadcast on Aztec L2 because we commonly send a private log with information about the operation to an L2 recipient, who then uses it for discovery (e.g. it can inform the L2 recipient about a deposit to Aztec).

Other than this, the relayer behaves just like an ERC4337 relayer: it is not trusted and it is profit-motivated.
It simulates an operation and submits it on L1 only if it is profitable to do so.

There will be multiple relayers in competition with each other.
Hence we do not need to worry about relaying liveness, and a relayer can treat each operation as an ephemeral piece of data: if the operation is dropped from its db/memory for whatever reason, a different relayer will relay it.

Given this competition, and given that relaying is permissionless, the relayer needs to protect itself against reverts.
This is achieved by:
- relaying the operations via an `OperationExecutor` contract that reverts when the payout does not cover the gas cost (see [Payout and profit](#payout-and-profit)).
- capping the priority fee at the most that the Oxide subsidies pay for (`MAX_PRIORITY_FEE_WEI`, 0.1 gwei), so a subsidized operation does not leave the relayer paying for the rest of its priority fee.
- on mainnet, submitting the transaction through Flashbots Protect to avoid including reverting transactions and to keep it out of the public mempool.

On Sepolia, the relayer submits through its configured read RPC to the public mempool. An included transaction that reverts consumes gas. Local transaction expiry does not cancel a public-mempool transaction or release its nonce.

Since broadcasting happens via an L2 tx that must pay Fee Juice, relayers are protected against DoS attacks.

## Broadcaster.nr

Anyone can call the `broadcast` function on the `Broadcaster` contract with `(target, payoutToken, calldata, condition)`.
Because the caller selects the `payoutToken`, a relayer may choose to accept only those operations that pay out in a token from its own approved list.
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


## Payout and profit

All amounts are in `payoutToken`, converted from ETH with the Chainlink ETH/USD price and the USD value of `payoutToken`. The relayer reads no market price for a token: a USD token is worth one USD, and an ERC-4626 share of a USD token, for example sUSDS, is worth the assets that the vault converts it to.

The `OperationExecutor` sends the full payout of an operation to the relayer. It reverts when:
- `payout < max(minPayout, gasToCover × tx.gasprice)`

This section uses these terms:
- `baseFee` = the base fee of the latest block when the relayer quotes.
- `priorityFee = min(eth_maxPriorityFeePerGas, MAX_PRIORITY_FEE_WEI)`.
- `gasToCover` = the gas that the simulation uses after refunds, plus calldata padding.
- `gasUsed` = the gas that the sent transaction actually uses after refunds.
- `tokenWeiPerEth` = the price of 1 ETH in `payoutToken` units.
- `tx.gasprice` = the base fee at inclusion plus `priorityFee`, but not more than `maxFeePerGas`.
- `maxFeePerGas = 2 × baseFee + priorityFee`. This headroom keeps the transaction valid while the base fee rises. Nothing is priced at it.
- gas cost = `gasToCover × tx.gasprice`.

### Evaluation sequence

1. Simulate `OperationExecutor::execute` with `minPayout = 0`, `gasToCover = 0` and `tokenWeiPerEth = 0`. The result is `payout`, the amount that the operation sends to the relayer.
2. Simulate `execute` again with `minPayout = payout`. Add calldata padding for the two nonzero arguments in the sent transaction to the gas that it uses after refunds. The result is `gasToCover`.
3. Simulate `execute` a third time with `minPayout = payout`, at a gas limit of 3/2 of the gas that step 2 uses. If this simulation fails, double the gas limit and simulate again, up to 15M gas. If the simulation fails at 15M gas, defer the operation. Add the same calldata padding to the gas limit of the simulation that passes. The result is the gas limit. If 2/3 of the gas limit is more than `gasToCover`, set `gasToCover` to 2/3 of the gas limit.
4. If `payout < gasToCover × (baseFee + priorityFee)`, defer the operation and evaluate it again later.
5. Send `execute` with the gas limit from step 3, `minPayout = 0`, `gasToCover` from step 2, and `tokenWeiPerEth` from the Chainlink ETH/USD price and the USD value of `payoutToken`. Each transaction contains one operation, because a subsidy pays only a [relayer transaction](./subsidy.md#relayer-transaction).

#### Why the simulations use one block

All simulations use `eth_simulateV1` on the same block: a new block on top of the latest block. A payout can change with the block. For example, a subsidy pays for the work that only the first call in a block does, such as the sUSDS drip. A step on a different block, such as `eth_estimateGas` on the latest block, can then require a payout that the operation does not pay on that block.

#### Why the gas of each simulation is less than 2^24

A transaction can use at most 2^24 gas (EIP-7825). Above this cap, an RPC node can execute a call with a different gas price. A subsidy that pays for gas at `tx.gasprice` then pays a different amount than in the sent transaction. Thus each simulation uses at most 15M gas, and the gas limit is at most 15M gas.

`eth_estimateGas` starts at the block gas limit, which is more than 2^24 on Sepolia and on mainnet. At that limit, a subsidy can pay less than the quoted payout, so the estimate reverts and the relayer defers the operation. This is a second reason why the relayer does not use `eth_estimateGas`.

#### Why step 1 uses zeroes

Step 1 measures the payout without a revert from the gas cost or from `minPayout`. With zero arguments, the executor requires a payout of `0`.

#### Why step 3 sets `minPayout = payout`

A lower gas limit can select a cheaper path than the quoted path:

- The target can run its work in a `try/catch`, and pay the relayer after the catch.
- A call can use only 63/64 of the remaining gas (EIP-150), and the caller keeps the other 1/64. At a low gas limit, the work runs out of gas and uses all of its gas. The target continues in the catch on the 1/64 that it kept.
- If the payout on the cheaper path covers the gas, the relayer gets a payout for an operation whose work did not run, and marks the operation as executed.

With `minPayout = payout`, the simulation at the gas limit reverts on any path that pays less than the quoted payout. Then the relayer does not send.

#### Why the gas limit is 3/2 of the gas used

The gas before refunds is at most 5/4 of the gas after refunds (EIP-3529). The rest covers the gas that the 63/64 rule keeps back in nested calls. Step 3 confirms that the limit is sufficient.

#### Why step 3 doubles the gas limit

A target can require more gas left than it uses. For example, an ERC-4337 EntryPoint requires the gas limits that a user operation declares, and these can be much more than the gas that the user operation uses. At 3/2 of the gas used, such a target reverts. Step 3 doubles the gas limit until a simulation passes, and the relayer sends the gas limit of that simulation.

#### Why `gasToCover` is at least 2/3 of the gas limit

The executor makes sure only that the payout covers `gasToCover`. The relayer pays for all gas that the sent transaction uses, up to the gas limit. A target that finds out that it runs in a simulation can use little gas in each simulation, and require a high gas limit. Then it can use all of the gas limit in the sent transaction.

With `gasToCover` at least 2/3 of the gas limit, the gas that the payout does not cover is at most half of the gas that it covers. The target pays the full payout, so this attack costs it at least two times what the relayer loses. At the first gas limit of 3/2 of the gas used, 2/3 of the gas limit is not more than the simulated `gasToCover`, so this rule changes only the gas to cover of an operation that needs a higher gas limit.

#### Why step 5 sets `minPayout = 0`

A subsidy pays for gas at `tx.gasprice`, so the payout at inclusion is not the quoted payout. If the base fee falls, the subsidy falls. Then a send with `minPayout = payout` reverts, although the relayer still breaks even.

Thus the send uses `minPayout = 0`, and the gas cost from `gasToCover` makes sure that the payout covers the gas.

### Older executors

A manifest entry keeps the `OperationExecutor` that it was deployed with. An executor deployed before the gas cost argument has `execute(target, data, payoutToken, minPayout)`, and it checks only `minPayout`. At startup, the relayer reads the `execute` selector in the code of each entry's executor. For an older executor, the relayer:
- calls the four-argument `execute` in each step,
- sends `minPayout = gasToCover × maxFeePerGas`, because `tx.gasprice` is never more than `maxFeePerGas`,
- sends the operation only when `payout` covers that `minPayout`.

Thus the relayer does not lose money on an older entry, but it defers more subsidized operations there than on a new entry.

### Where the profit comes from

- `profit = payout − gasUsed × tx.gasprice`

The gas cost is the break-even point of the relayer. It decides which operations the relayer sends, not what the relayer gets. The payer sets the payout:
- for an operation that the wallet prices, the wallet gets the gas cost from the relayer quote pricing and adds a margin.
- for a subsidized operation, the payout is the fee or tip of the user, plus the subsidy (see [subsidy.md](./subsidy.md)).

The relayer does not add a margin to the gas cost. Relaying is permissionless, so a relayer that adds a margin loses the operation to a relayer at break-even. A subsidy pays for gas at the gas price of the transaction, so a minimum above the gas cost also stops subsidized operations.

## Deployment compatibility

The relayer reads the public schema v5 `v<major>/<environment>/releases.json`, which lists every published deployment with a channel. A deployment lists its bridges, one for each Portal, and the relayer reads each bridge as its own entry, with the fields that its deployment shares. Its required `OXIDE_PORTAL` selects one pinned entry and therefore one L2. At startup, the process checks that the Aztec node reports that entry's rollup version. It starts a worker for each entry on that L2 with `withdrawalProtocol: "l1-operation"`, except Portals in its exclude list and, when an accepted payout-token list is configured, entries whose advertised token is not in the list. A worker checks each operation's chosen payout token against its accepted tokens too. The pinned entry follows the same worker policy; its `fpc-funding` and `epoch-proofs` modes still follow the pin when its worker is skipped.

Each selected deployment uses its own Portal, Broadcaster, executor, enclave and SQLite file. The pinned worker starts inline and can stop process startup; other workers have bounded retries and do not stop the process. The relayer rereads the list every five minutes to add workers, without stopping workers whose entries disappear. A failed refresh leaves existing workers running. Selected entries can share one Broadcaster: the bridges of one deployment always do, and deployments can reuse a channel. The workers of those entries read the same operations, so the relayer gives each operation to exactly one of them. A withdrawal finalization goes to the worker of the Portal that its withdrawal message names, whatever contract it targets. Discovery resumes saved state or starts at the proven tip on a fresh database because broadcast payloads have a limited lifetime. FPC-funding services stay with the primary deployment. Epoch-proof services use the primary deployment by default. The operator can choose the tokens that the prover accepts as payout. Then the epoch-proof services use each deployment on the same rollup version whose portal pays in one of these tokens.

Relayer IDs are independent deployments. Several IDs can serve the same L2 and Portal, but a single process uses one Aztec node and one L2. Each ID has its own signer and state; running replicas under one ID needs a separate ownership design. The entry publisher writes category files under `bridges/` or `apps/` and the channel-bearing environment list, while the relayer has no dependency on a deployment receipt. A full deployment may be published when no relayer serves it: its registration and CCIP smoke run, the funded-deposit step is marked skipped, and a later composition can upgrade that evidence after a relayer begins serving the Portal.

## Releases

The relayer is not part of the protocol. External operators run it in prod, and we run it only in dev and staging. So the relayer has its own semantic version, separate from the protocol labels (`staging/vN`, `prod/vN`). A relayer fix does not need a protocol deployment.

A `relayer/vX.Y.Z` tag on `main`, or on the `release/relayer-X.Y.x` branch of its line, publishes the image `azteclabs/oxide-relayer:X.Y.Z`. The version tells operators what changed:

- MAJOR: a breaking change to flags, environment variables, or the state database, or support removed for a live prod deployment.
- MINOR: support for a new deployment or protocol version, or a new feature.
- PATCH: fixes only.

Each release lists the prod manifest entries that it serves. A relayer serves the deployments that it can read (see [Deployment compatibility](#deployment-compatibility)).
