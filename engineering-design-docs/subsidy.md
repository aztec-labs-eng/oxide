# Subsidies

> **Do not change this document with an AI agent.** Only humans write this file.

A subsidy adds to the payout of an operation from its own funds. Thus a relayer can send an operation when the user's fee alone does not pay for the gas.

The relayer does not know about the subsidies. It simulates the payout of an operation, and the subsidy's payment is part of that payout (see [Payout and profit](./relayer.md#payout-and-profit)). A subsidy reads the context of the `OperationExecutor` to identify the transaction that it pays for.

## Goals

Each subsidy has two goals:
- **Liveness**: the subsidy adds to the user's fee so that the payout is at least the gas cost of the relayer's transaction, up to a [gas price limit](#when-liveness-holds), unless the subsidy's balance or gas ceiling limits the payment.
- **No farming**: the profit is at most the fee. A farmer who relays their own sweep also pays the fee, so the farmer gains nothing.

## Relayer transaction

The relayer sends an operation to the subsidy, not to the operation's contract, and the subsidy runs the operation. Thus the gas of the operation is in the subsidy's call, and the subsidy can measure it.

A subsidy pays for the gas of the whole transaction, but it can measure only the gas of its own call. It can calculate the gas outside its call for only one shape of transaction, the relayer transaction:
- A code-free EOA sends the transaction. A contract, or an EOA with an EIP-7702 delegation, is not a code-free EOA.
- The transaction is one call to `OperationExecutor.execute`, and the subsidy is the target of this call. The executor calls its target one time, so the transaction contains one subsidy call.
- The operation pays its fee to the executor, in the subsidy's token.

The subsidy reads these facts from `OperationExecutor.executionContext()`. For any other shape, the subsidy pays nothing. The operation still runs, and the caller still gets the user's fee. The stablecoin withdrawal subsidy is different when its caller does not run the `OperationExecutor` code: it reverts, so that an incorrect code hash or caller is visible. The stablecoin withdrawal subsidy also pays nothing when the recipient can change the gas outside its measurement.

Thus a relayer must send each operation from a code-free EOA, one operation in each transaction, through the `OperationExecutor`.

## Terms

This document uses the terms of [Payout and profit](./relayer.md#payout-and-profit), and these terms:
- `fee` = the sweep fee that the SIPA pays to the relayer.
- `callGas` = the gas that the subsidy measures in its own call. This includes the operation and the price feed read.
- `outsideGas` = the gas of a relayer transaction that the subsidy does not measure: the base gas, the calldata, the gas of the executor before and after its call to the subsidy, and the subsidy's payment.
- `refunds` = the EIP-3529 refunds of the storage slots that the transaction clears or restores, as the EVM applies them.
- `subsidyGas = min(callGas + outsideGas − refunds, ceiling)`. Each operation type has a ceiling.
- `gasPrice = min(tx.gasprice, block.baseFee + MAX_PRIORITY_FEE_WEI)`.
- `target = subsidyGas × gasPrice + min(targetRelayerProfit, fee)`.
- `subsidy = min(target − fee, maxSubsidyPerOperation)` when `target > fee`, else 0. Thus `payout = fee + subsidy = min(max(fee, target), fee + maxSubsidyPerOperation)`.

## Deposit subsidy

The deposit subsidy pays for a SIPA sweep: a deposit, a registration or a passkey addition. The subsidy calls the sweep of the SIPA, so the whole sweep runs in the subsidy's call. It pays only a sweep that credits at least `minCreditedAmount` to L2.

### When liveness holds

`profitCoveredGas = gasToCover − subsidyGas` is the gas that the subsidy does not pay. The relayer pays for it from its profit. It is the gas that the subsidy purposefully prices below `gasUsed`, plus the relayer's calldata padding.

Liveness holds only up to a gas price limit. Above the limit, the relayer defers the sweep until the gas price falls. Two limits apply based on the config:
- `profitLimit = (min(targetRelayerProfit, fee) − 1 token-wei) / profitCoveredGas`. Above this gas price, the profit does not pay for `profitCoveredGas`.
- `budgetLimit = (fee + maxSubsidyPerOperation) / gasToCover`. Above this gas price, `maxSubsidyPerOperation` stops the payout below the gas cost.

Liveness holds while `tx.gasprice ≤ min(profitLimit, budgetLimit)`, the subsidy's balance is sufficient, and the ETH/USD feed answer is positive, not later than the block time, and at most MAX_PRICE_AGE (3,900 s) old. With any other feed answer, the subsidy is 0. Each operation type has its own limits, because `fee` and `gasToCover` are different. The ceiling is not a gas price limit: it limits the gas of one sweep at any gas price.

With `tx.gasprice ≤ min(profitLimit, budgetLimit)`:
1. `priorityFee ≤ MAX_PRIORITY_FEE_WEI`, so `gasPrice = tx.gasprice`.
2. `tx.gasprice ≤ profitLimit`, so `min(targetRelayerProfit, fee) ≥ profitCoveredGas × tx.gasprice + 1 token-wei`. The subsidy rounds its gas cost in tokens down, and the executor rounds the required payout up. The 1 token-wei covers this rounding. `gasToCover = subsidyGas + profitCoveredGas`, so `target = subsidyGas × tx.gasprice + min(targetRelayerProfit, fee) ≥ gasToCover × tx.gasprice`. target is a whole number of token-wei, so it is at least the gas cost rounded up.
3. `tx.gasprice ≤ budgetLimit`, so `fee + maxSubsidyPerOperation ≥ gasToCover × tx.gasprice`. Thus `payout = min(max(fee, target), fee + maxSubsidyPerOperation) ≥ gasToCover × tx.gasprice`, the gas cost.

### Why farming is prevented

Farming is prevented only while `subsidyGas ≤ gasUsed`. This is why the subsidy pays only a [relayer transaction](#relayer-transaction), and why it subtracts the refunds that the EVM gives back. When a refund depends on state that anyone can change, such as the executor's balance, the subsidy reads that state.

With `subsidyGas ≤ gasUsed`:
1. `gasPrice ≤ tx.gasprice` and `min(targetRelayerProfit, fee) ≤ fee`, so `target ≤ gasUsed × tx.gasprice + fee`.
2. `payout ≤ max(fee, target) ≤ gasUsed × tx.gasprice + fee`.
3. Thus `profit = payout − gasUsed × tx.gasprice ≤ fee`.