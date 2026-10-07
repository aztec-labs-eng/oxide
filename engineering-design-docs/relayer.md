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
- capping the priority fee at the most that the Oxide subsidies pay for (`MAX_PRIORITY_FEE_WEI`, 0.1 gwei), so a subsidized operation does not leave the relayer paying for the rest of its tip.
- sending each operation from a code-free EOA, one operation in each transaction, through the `OperationExecutor`. The subsidy pays for the whole transaction of such an operation, and pays nothing if a contract or a delegated EOA sends it.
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

All amounts are in `payoutToken`, converted from ETH with the Chainlink ETH/USD price.

The `OperationExecutor` sends the full payout of an operation to the relayer. It reverts when:
- `payout < max(minPayout, gasToCover × tx.gasprice)`

This section uses these terms:
- `baseFee` = the base fee of the latest block when the relayer quotes.
- `tip = min(eth_maxPriorityFeePerGas, MAX_PRIORITY_FEE_WEI)`.
- `gasToCover` = the gas that the simulation uses after refunds, plus calldata padding.
- `gasUsed` = the gas that the sent transaction actually uses after refunds.
- `tokenWeiPerEth` = the price of 1 ETH in `payoutToken` units.
- `tx.gasprice` = the base fee at inclusion plus the tip, but not more than `maxFeePerGas`.
- `maxFeePerGas = 2 × baseFee + tip`. This headroom keeps the transaction valid while the base fee rises. Nothing is priced at it.
- gas cost = `gasToCover × tx.gasprice`.

### Evaluation sequence

1. Simulate `OperationExecutor::execute` with `minPayout = 0`, `gasToCover = 0` and `tokenWeiPerEth = 0`. The result is `payout`, the amount that the operation sends to the relayer.
2. Estimate the gas of `execute` with `minPayout = payout`. Add calldata padding for the two nonzero arguments in the sent transaction. The result is the gas limit.
3. Simulate `execute` again with `minPayout = payout`. Add the same calldata padding to the gas that it uses after refunds. The result is `gasToCover`.
4. If `payout < gasToCover × (baseFee + tip)`, defer the operation and evaluate it again later.
5. Send `execute` with the gas limit from step 2, `minPayout = 0`, `gasToCover` from step 3, and `tokenWeiPerEth` from the Chainlink ETH/USD price.

#### Why step 1 uses zeroes

Step 1 measures the payout without a revert from the gas cost or from `minPayout`. With zero arguments, the executor requires a payout of `0`.

#### Why step 2 sets `minPayout = payout`

`eth_estimateGas` returns the lowest gas limit at which the transaction does not revert. This limit can select a cheaper path than the quoted path:

- The target can run its work in a `try/catch`, and pay the relayer after the catch.
- A call can use only 63/64 of the remaining gas (EIP-150), and the caller keeps the other 1/64. At a low gas limit, the work runs out of gas and uses all of its gas. The target continues in the catch on the 1/64 that it kept.
- If the payout on the cheaper path covers the gas, the relayer gets a payout for an operation whose work did not run, and marks the operation as executed.

With `minPayout = payout`, the estimate reverts on any path that pays less than the quoted payout.

#### Why step 5 sets `minPayout = 0`

A subsidy pays for gas at `tx.gasprice`, so the payout at inclusion is not the quoted payout. If the base fee falls, the subsidy falls. Then a send with `minPayout = payout` reverts, although the relayer still breaks even.

Thus the send uses `minPayout = 0`, and the gas cost from `gasToCover` makes sure that the payout covers the gas.

### Where the profit comes from

- `profit = payout − gasUsed × tx.gasprice`

The gas cost is the break-even point of the relayer. It decides which operations the relayer sends, not what the relayer gets. The payer sets the payout:
- for an operation that the wallet prices, the wallet gets the gas cost from the relayer quote pricing and adds a margin.
- for a subsidized operation, the payout is the fee or tip of the user, plus the subsidy.

The relayer does not add a margin to the gas cost. Relaying is permissionless, so a relayer that adds a margin loses the operation to a relayer at break-even. A subsidy pays for gas at the gas price of the transaction, so a minimum above the gas cost also stops subsidized operations.

### Subsidies

Two subsidies add to the payout from their own funds. The deposit subsidy pays for a sweep: a deposit, a registration or a metadata update. The withdrawal subsidy pays for an exit: a withdrawal or a refund. Each subsidy has two goals:
- **Liveness**: the subsidy adds to the user's payment so that the payout is at least the gas cost of the relayer's transaction, unless the subsidy's balance, its maximum per operation, or its gas ceiling limits the payment.
- **No farming**: the profit is at most what the user pays the relayer: the sweep fee or the relayer tip of the exit. A farmer who relays their own operation also pays this amount, so the farmer gains nothing.

A subsidy pays only an operation in a relayer transaction. In a relayer transaction, a code-free EOA sends one `execute` to the `OperationExecutor`, and the operation pays its fee or tip to that executor.

This section uses these terms:
- `callGas` = the gas that the subsidy measures in its own call. This includes the operation and the price feed read.
- `outsideGas` = the gas of a relayer transaction the subsidy does not measure: any base gas, the calldata, the gas of the executor before and after its call to the subsidy, and the subsidy's payment.
- `refunds` = the EIP-3529 refunds of the storage slots that the transaction clears or restores, as the EVM applies them.
- `subsidyGas = min(callGas + outsideGas − refunds, ceiling)`. Each operation type has a ceiling.
- `gasPrice = min(tx.gasprice, block.baseFee + MAX_PRIORITY_FEE_WEI)`.
- `unpricedGas = gasToCover − subsidyGas` is the gas that the subsidy does not price. 

#### Deposit subsidy

The deposit subsidy only pays a sweep that credits at least `minCreditedAmount` to L2.

Terms:
- `fee` = the sweep fee that the SIPA pays to the relayer.
- `target = subsidyGas × gasPrice + min(targetRelayerProfit, fee)`.
- `subsidy = target − fee` when `target > fee`, else 0. Thus `payout = fee + subsidy = max(fee, target)`.

**Why liveness holds**:

`min(targetRelayerProfit, fee)` must be at least `unpricedGas × tx.gasprice` at every gas price where `maxSubsidyPerOperation` does not limit the subsidy.

With that:
1. `tip ≤ MAX_PRIORITY_FEE_WEI`, so `gasPrice = tx.gasprice`.
2. `payout ≥ target = subsidyGas × tx.gasprice + min(targetRelayerProfit, fee)`.
3. `min(targetRelayerProfit, fee) ≥ unpricedGas × tx.gasprice`, so `payout ≥ gasToCover × tx.gasprice`, the gas cost.

#### Withdrawal subsidy

The portal does not know the subsidy. Thus a relayer sends an exit to the withdrawal subsidy, which sends the calldata to the portal unchanged, so `callGas` includes the portal call. 

The withdrawal executor calls the subsidy during the exit, and the subsidy pays only when this call comes, because an exit through another executor runs code that the subsidy does not know. 

The subsidy pays only a withdrawal whose amount after the prover tip is more than the portal's FPC funding cut.
- `relayerTip` = the tip that the exit pays to the relayer.
- `startPrice` = the start price of the exit's flow. At or below this gas price, the subsidy pays nothing.
- `subsidy = subsidyGas × max(gasPrice − startPrice, 0)`. Thus `payout = relayerTip + subsidy`.

**Why liveness holds**:

`relayerTip` must be at least `subsidyGas × min(tx.gasprice, startPrice) + unpricedGas × tx.gasprice` at every gas price where `maxSubsidy` does not limit the subsidy.

With that:
1. `tip ≤ MAX_PRIORITY_FEE_WEI`, so `gasPrice = tx.gasprice`.
2. `payout ≥ relayerTip + subsidyGas × max(tx.gasprice − startPrice, 0)`.
3. `min(tx.gasprice, startPrice) + max(tx.gasprice − startPrice, 0) = tx.gasprice`, so `payout ≥ gasToCover × tx.gasprice`, the gas cost.

#### Why no farming holds

The subsidy must measure `subsidyGas ≤ gasUsed`. In a relayer transaction, the gas unmeasured by the subsidy is `outsideGas`, and the subsidy subtracts the refunds that the EVM gives back. In any other transaction, the subsidy cannot know the gas outside its call. This is why the subsidy pays only a relayer transaction.

For the deposit subsidy:
1. `gasPrice ≤ tx.gasprice` and `min(targetRelayerProfit, fee) ≤ fee`, so `target ≤ gasUsed × tx.gasprice + fee`.
2. `payout = max(fee, target) ≤ gasUsed × tx.gasprice + fee`.
3. Thus `profit = payout − gasUsed × tx.gasprice ≤ fee`.

For the withdrawal subsidy:
1. `gasPrice ≤ tx.gasprice` and `startPrice ≥ 0`,  so `subsidy ≤ subsidyGas × max(gasPrice − startPrice, 0) ≤ gasUsed × tx.gasprice`.
2. `payout = relayerTip + subsidy ≤ gasUsed × tx.gasprice + relayerTip`.
3. Thus `profit = payout − gasUsed × tx.gasprice ≤ relayerTip`.

## Deployment compatibility

The relayer watches the pinned portal and historical manifest entries on the same rollup version that declare `withdrawalProtocol: "l1-operation"`. Historical entries with a missing or different protocol are ignored. The relayer reads only the pinned entry and these historical entries. If it cannot read a historical entry, for example because the entry does not have a field that this relayer uses, it logs a warning and does not watch that entry. Labels do not determine compatibility. In L1-operation mode, the relayer refreshes the manifest every 5 minutes to add compatible workers and keeps existing workers active.

Each selected deployment uses the existing L1-operation pipeline and its own database, portal, broadcaster, token, executor, and enclave. Historical startup failures have a bounded retry schedule and do not stop the primary worker. Discovery resumes saved state or starts at the proven tip on a fresh database because broadcast payloads have a limited lifetime. Epoch-proof and FPC-funding services stay with the primary deployment.

## Releases

The relayer is not part of the protocol. External operators run it in prod, and we run it only in dev and staging. So the relayer has its own semantic version, separate from the protocol labels (`staging/vN`, `prod/vN`). A relayer fix does not need a protocol deployment.

A `relayer/vX.Y.Z` tag on `main` publishes the image `azteclabs/oxide-relayer:X.Y.Z`. The version tells operators what changed:

- MAJOR: a breaking change to flags, environment variables, or the state database, or support removed for a live prod deployment.
- MINOR: support for a new deployment or protocol version, or a new feature.
- PATCH: fixes only.

Each release lists the prod manifest entries that it serves. A relayer serves the deployments that it can read (see [Deployment compatibility](#deployment-compatibility)).
