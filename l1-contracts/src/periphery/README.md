# Periphery contracts

## Subsidies

[DepositSubsidy.sol](./DepositSubsidy.sol) and [StablecoinWithdrawalSubsidy.sol](./StablecoinWithdrawalSubsidy.sol) implement the [subsidies](../../../engineering-design-docs/subsidy.md). This section tells where their gas figures come from and how the tests measure them. In this README, the withdrawal subsidy is the subsidy of the stablecoin withdrawal executor. The plain withdrawal executor and the Sky withdrawal executor use [PlainWithdrawalSubsidy.sol](./PlainWithdrawalSubsidy.sol), which prices a fixed gas for each flow.

### Measurement

Forge gives no transaction receipt. Thus [RelayerTransaction.sol](../../test/periphery/RelayerTransaction.sol) calculates `gasUsed` of a relayer transaction from `vm.lastCallGas`, with the base gas, the calldata gas and the refund, as the EVM does.

[DepositSubsidy.gasRows.fork.t.sol](../../test/subsidy-check/fork/DepositSubsidy.gasRows.fork.t.sol) calibrates `EXECUTOR_PATH_GAS` and the refund constants. It relays each mainnet deposit flow through the real executor, subsidy, SIPA and portal, checks that `subsidyGas` is at most `gasUsed`, and pins the gas that the subsidy does not price to within 500 gas. That gas is part of `profitCoveredGas` in [When liveness holds](../../../engineering-design-docs/subsidy.md#when-liveness-holds). [DepositSubsidy.executorPath.t.sol](../../test/subsidy-check/subsidies/DepositSubsidy.executorPath.t.sol) relays a sweep with 1 KiB of zero proofs, and checks that `subsidyGas` is at most `gasUsed`, and at most 2,000 gas (`UNDERPAY_TOLERANCE`) below it.

[StablecoinWithdrawalSubsidy.gasRows.fork.t.sol](../../test/subsidy-check/fork/StablecoinWithdrawalSubsidy.gasRows.fork.t.sol) calibrates `EXIT_PATH_GAS` and the refunds of each payout route in the same way, for each withdrawal row. [StablecoinWithdrawalSubsidy.relays.t.sol](../../test/subsidy-check/subsidies/StablecoinWithdrawalSubsidy.relays.t.sol) relays a withdrawal from an `OperationExecutor` that holds the token, and checks that `subsidyGas` is at most `gasUsed`, and at most 2,000 gas below it.

Forge can make the storage of an account cold again, but not the account. Thus each check sends its transaction before any other step of the test touches the accounts of that transaction. Forge counts the refund of a storage slot from the start of the test, so `setUp` gives tokens to each account that the transaction touches.

The unit tests read a mock price feed, which uses less gas than the Chainlink feed. [DepositSubsidy.gasRows.fork.t.sol](../../test/subsidy-check/fork/DepositSubsidy.gasRows.fork.t.sol) relays each mainnet deposit flow with the mainnet tokens and the Chainlink ETH/USD feed, and pins its gas row in the [subsidy check](../../subsidy-check/README.md#gas-rows). It also checks that `subsidyGas` is at most `gasUsed`, for a relayer that holds the payout token and for one that does not. The USDC sweeps swap to DAI through the Maker LitePSM, and the USDT sweeps through the Curve 3pool. [StablecoinWithdrawalSubsidy.routes.fork.t.sol](../../test/subsidy-check/fork/StablecoinWithdrawalSubsidy.routes.fork.t.sol) relays withdrawals with mainnet DAI and the Chainlink ETH/USD feed, each as its own transaction: the USDC route through the Maker LitePSM with PSM dust, a zero tip, and the recipients that the subsidy does not pay.

The `e2e_deposit_subsidy/sweeps` suite checks the gas rows of three flows against the receipts of their relayer transactions, and the `e2e_withdrawal_subsidy` suite checks the gas row of a withdrawal in the same way.

### Gas refunds

No contract can read the EIP-3529 refund of its transaction. Thus each subsidy subtracts a constant for each slot that its transaction clears or restores. The tests in [Measurement](#measurement) compare these constants with the refund that forge counts.

The withdrawal subsidy also subtracts the refunds of the payout route, which it reads from the user payload. The executor takes these slots back to their start value:
- USDC: the executor's DAI allowance to the PSM.
- USDT: the executor's DAI allowance to the 3pool, the 3pool's reentrancy lock and the executor's USDT balance.
- A gas share that the executor pays: the executor's WETH balance and the pair's lock.

A slot that starts at zero refunds 19,900 gas, and a slot that starts above zero refunds 2,800. The subsidy reads the executor's USDT balance before the withdrawal, because anyone can send tokens to the executor. The executor skips a gas share when the pair's price is more than 2% from the feed, and then it makes no refund. Thus the subsidy subtracts the refunds of a gas share only when the ETH balance of the recipient is higher after the withdrawal. It reads the executor's WETH balance then: the executor takes that balance back to its start value, so the value after the withdrawal is the start value. `StablecoinWithdrawalSubsidy.meter.t.sol` checks the slots of each route, and the withdrawal gas rows compare them with the refund that forge counts.

The deposit subsidy pays less gas than the relayer spends in one case, which is on the safe side:
- A USDC or USDT sweep of a SIPA that already holds DAI. The subsidy subtracts the refund of a DAI balance that starts at zero, so the relayer gets up to 15,100 gas less. This occurs only when someone sends DAI to the SIPA outside the intended deposit flow.

The withdrawal subsidy pays less gas than the relayer spends in one case, which is on the safe side. A withdrawal with a zero tip leaves the payout slot of the `OperationExecutor` for the payment after the meter. `EXIT_PATH_GAS` assumes that the tip already wrote it, so the relayer gets about 20,000 gas less.

The withdrawal subsidy does not pay a withdrawal whose recipient changes the refunds or the payment after the meter. The withdrawal still runs, and the relayer gets only the tip:
- A gas share to a recipient with code. The executor sends the ETH of a gas share with all the gas of the call. The code of the recipient can make refunds that the meter does not subtract, or warm and write the slots that the payment after the meter writes. An EOA with an EIP-7702 delegation has code.
- On the route that pays the portal's asset, the relayer or the subsidy as the recipient. The withdrawal writes a balance slot that the payment after the meter also writes, so that payment costs about 4,800 gas less than `EXIT_PATH_GAS`.
- On the USDC route, the PSM pocket as the recipient. The pocket's USDC balance goes back to its start value, which refunds 2,800 gas more.
- On the USDT route, the 3pool as the recipient. The pool's USDT balance goes back to its start value, which refunds 2,800 gas more.

The subsidies do not subtract a refund of 4,800 gas in two cases. In these cases, `subsidyGas` can be more than `gasUsed`, which [Why farming is prevented](../../../engineering-design-docs/subsidy.md#why-farming-is-prevented) does not allow:
- The payment that empties a subsidy's balance. This occurs once for each top-up.
- The withdrawal that empties the portal's balance. This occurs once until deposits fill the portal again.

## Subsidy gas ceilings

Each SIPA factory has a ceiling in [DepositSubsidy.sol](./DepositSubsidy.sol) that limits `subsidyGas`. Below its ceiling, the meter prices an operation. When an operation goes over the ceiling constant, the relayer pays for the gas over it. A factory with a ceiling of 0 gets no subsidy, and the subsidy rejects an unlisted factory. The constructor takes the starting ceilings, and the owner can set a ceiling with `setSweepGasCeiling`. Each payout route of a withdrawal has a ceiling in [StablecoinWithdrawalSubsidy.sol](./StablecoinWithdrawalSubsidy.sol): `WITHDRAWAL_GAS_CEILING` for DAI, `USDC_ROUTE_GAS_CEILING` and `USDT_ROUTE_GAS_CEILING`. A gas share adds `GAS_SHARE_GAS_CEILING`. These ceilings are constants. Keep each ceiling between the chain cost of the most expensive honest withdrawal of its route and 10% above that cost. That withdrawal has an Outbox path of 20 levels, a recipient that holds none of the output token, and a gas share to a new account. Its withdrawal gas row measures it on the fork. The relayer's fresh-balance gas is not part of a ceiling, because the meter adds it to each ceiling.

For each mainnet deposit flow, [DepositSubsidy.gasRows.fork.t.sol](../../test/subsidy-check/fork/DepositSubsidy.gasRows.fork.t.sol) measures the gas that the subsidy does not price, with the gas over a ceiling constant, and pins it in the flow's gas row. For each withdrawal row, [StablecoinWithdrawalSubsidy.gasRows.fork.t.sol](../../test/subsidy-check/fork/StablecoinWithdrawalSubsidy.gasRows.fork.t.sol) does the same at an Outbox path of 20 levels. Each fork suite runs each relay as its own transaction, so it measures the gas that the chain charges. The [subsidy check](../../subsidy-check/README.md#gas-rows) then tests that the relayer's margin, the smaller of `targetRelayerProfit` and the sweep tip, pays for that gas at the flow's target gas price. When you change a deposit or registration ceiling, the deploy allowance or a swap hop, update the gas rows and run the subsidy check.

Other gas pins:
- [DepositSubsidy.sweepGas.t.sol](../../test/subsidy-check/subsidies/DepositSubsidy.sweepGas.t.sol) checks that the meter, not the ceiling, prices a resweep through the deploy entry and the cheapest registration.

Add-passkey sweeps get no subsidy: the ceiling of the add-passkey factory is 0.

Measure again when the gas of an operation changes.

## Withdrawal subsidy executors

The withdrawal subsidy accepts each executor that runs the `OperationExecutor` code that the subsidy was built with (`OPERATION_EXECUTOR_CODEHASH`). The `OperationExecutor` has no immutables, so the subsidy pays the relays of every channel's executor, and a bridge needs no channel when it deploys. When the code of the `OperationExecutor` changes, the new executor has another code hash, so the existing withdrawal subsidies reject its relays.
