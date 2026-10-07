# Periphery contracts

## Subsidies

[DepositSubsidy.sol](./DepositSubsidy.sol) and [WithdrawalSubsidy.sol](./WithdrawalSubsidy.sol) implement the [subsidies](../../../engineering-design-docs/relayer.md#subsidies). This section tells where their gas figures come from and how the tests measure them.

### Measurement

Forge gives no transaction receipt. Thus [RelayerTransaction.sol](../../test/periphery/RelayerTransaction.sol) calculates `gasUsed` of a relayer transaction from `vm.lastCallGas`, with the base gas, the calldata gas and the refund, as the EVM does.

Two tests send each kind of relayer transaction through the real executor, subsidy and portal. They check that `subsidyGas` is at most `gasUsed`, and at most 2,000 gas below it. This calibrates the gas of the executor's path and checks the refund constants. The difference is part of `unpricedGas` in [Subsidies](../../../engineering-design-docs/relayer.md#subsidies).
- [DepositSubsidy.executorPath.t.sol](../../test/periphery/DepositSubsidy.executorPath.t.sol) sends each sweep through the SIPA, and calibrates `EXECUTOR_PATH_GAS`.
- [WithdrawalSubsidy.relayedExit.t.sol](../../test/periphery/WithdrawalSubsidy.relayedExit.t.sol) sends each withdrawal and refund through the withdrawal executor, and calibrates `EXIT_PATH_GAS`.

Forge can make the storage of an account cold again, but not the account. Thus each check sends its transaction before any other step of the test touches the accounts of that transaction. Forge counts the refund of a storage slot from the start of the test, so `setUp` gives tokens to each account that the transaction touches.

The unit tests read a mock price feed, which uses less gas than the Chainlink feed. [DepositSubsidy.executorPath.fork.t.sol](../../test/fork/DepositSubsidy.executorPath.fork.t.sol) and [WithdrawalSubsidy.relay.fork.t.sol](../../test/fork/WithdrawalSubsidy.relay.fork.t.sol) make the same checks with mainnet DAI and the Chainlink ETH/USD feed.

The `e2e_deposit_subsidy`, `e2e_withdrawal_subsidy` and `e2e_refund_subsidy` ladders check each payment against the gas in the receipt of its settlement.

### Gas refunds

No contract can read the EIP-3529 refund of its transaction. Thus each subsidy subtracts a constant for each slot that its transaction clears or restores. The tests in [Measurement](#measurement) compare these constants with the refund that forge counts.

The subsidies do not subtract a refund of 4,800 gas in three cases. In these cases, `subsidyGas` can be more than `gasUsed`, which [Why no farming holds](../../../engineering-design-docs/relayer.md#why-no-farming-holds) does not allow:
- The payment that empties a subsidy's balance. This occurs once for each top-up.
- The exit that empties the portal's balance. This occurs once until deposits fill the portal again.
- A metadata update that clears a field of the user record. This occurs for each cleared field.

`UpdateMetadataSIPAClearedFieldsTest` in [UpdateMetadataSIPA.t.sol](../../test/periphery/UpdateMetadataSIPA.t.sol) relays the cheapest known form of this update: it clears every field that the registry lets it clear, with a k1 signature and no name-portal message. A cheaper update makes these refunds a larger part of `subsidyGas`. The test checks that:
- `subsidyGas` is at most these refunds more than `gasUsed`.
- A farmer who relays this update loses money at the worst gas price, with `targetRelayerProfit` 0.1 DAI and `maxSubsidyPerOperation` 12 DAI. At this gas price, `maxSubsidyPerOperation` starts to limit the subsidy. Below it, the farmer's gain increases with the gas price. Above it, the gain decreases.

The margin is small. The test fails at `maxSubsidyPerOperation` 13 DAI or at `targetRelayerProfit` 0.117 DAI. Before you increase either value, set the new value in the test. A new registry or controller (`NameRegistry.updateAccountMetadataRegistry`) can let an update clear more fields. Before you bind one, run this test against it.

## Subsidy gas ceilings

The ceilings in [DepositSubsidy.sol](./DepositSubsidy.sol) and [WithdrawalSubsidy.sol](./WithdrawalSubsidy.sol) limit `subsidyGas`. Below its ceiling, the meter prices an operation. Keep the deposit, registration and exit ceilings, and the deploy allowance, between the chain cost of a representative cold operation and 10% above that cost. For an exit, the representative operation is the most expensive honest exit of its flow: a withdrawal with an Outbox path of 20 levels, a frozen-notes refund of the most notes, and each deposit refund.

Each calibration test adds a chain-cost offset to the gas that forge counts:
- [DepositSubsidy.executorPath.t.sol](../../test/periphery/DepositSubsidy.executorPath.t.sol) calibrates the deposit ceiling and the deploy allowance against a relayer transaction. Its offset, `HARNESS_TO_CHAIN_RELAY`, comes from the receipts of the `e2e_deposit_subsidy` ladder.
- [WithdrawalSubsidy.relayedExit.t.sol](../../test/periphery/WithdrawalSubsidy.relayedExit.t.sol) calibrates the exit ceilings against a relayer transaction, with the gas of the real refund verifiers. Its offset, `HARNESS_TO_CHAIN_WITHDRAWAL_RELAY`, comes from the receipts of the `e2e_withdrawal_subsidy` ladder.
- [DepositSubsidy.sweepGas.t.sol](../../test/periphery/DepositSubsidy.sweepGas.t.sol) calibrates the registration ceiling against a direct registration sweep. Its offset, `HARNESS_TO_CHAIN` in [SweepGasFixture.sol](../../test/periphery/SweepGasFixture.sol), adds the gas that the deployed contracts use and the test mocks do not. The test also checks that the meter, not the ceiling, prices a cheap relayer transaction.
- [UpdateMetadataSIPA.t.sol](../../test/periphery/UpdateMetadataSIPA.t.sol) checks that a metadata update is below its ceiling.
- [SIPA.stableSweep.fork.t.sol](../../test/fork/SIPA.stableSweep.fork.t.sol) measures the USDC and USDT swap allowances on the pinned mainnet fork. The subsidy adds them to the base ceiling.

Calibrate again when the gas of an operation changes.

## Withdrawal subsidy executors

The withdrawal subsidy accepts its deployment's `OPERATION_EXECUTOR` and each executor that the owner adds with `setExtraOperationExecutor`. When the code of the `OperationExecutor` changes, the new executor has a new address. Before the relayers move to it, add it to each withdrawal subsidy that holds a balance, frozen deployments included. Remove it when no relayer uses it.

A refund broadcast names its executor as the tip recipient, so it settles only through that executor. The client can broadcast it again for the new executor with the same proof and TEE signature.
