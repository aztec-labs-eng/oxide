# Periphery contracts

## Subsidies

[DepositSubsidy.sol](./DepositSubsidy.sol) and [PlainWithdrawalSubsidy.sol](./PlainWithdrawalSubsidy.sol) implement the [subsidies](../../../engineering-design-docs/subsidy.md). This section tells where their gas figures come from and how the tests measure them.

### Measurement

Forge gives no transaction receipt. Thus [RelayerTransaction.sol](../../test/periphery/RelayerTransaction.sol) calculates `gasUsed` of a relayer transaction from `vm.lastCallGas`, with the base gas, the calldata gas and the refund, as the EVM does.

Two tests send each kind of relayer transaction through the real executor, subsidy and portal. They check that `subsidyGas` is at most `gasUsed`, and at most 2,000 gas below it. This calibrates the gas of the executor's path and checks the refund constants. The difference is part of `profitCoveredGas` in [When liveness holds](../../../engineering-design-docs/subsidy.md#when-liveness-holds).
- [DepositSubsidy.executorPath.t.sol](../../test/periphery/DepositSubsidy.executorPath.t.sol) sends each sweep through the SIPA, and calibrates `EXECUTOR_PATH_GAS`.
- [PlainWithdrawalSubsidy.relayedExit.t.sol](../../test/periphery/PlainWithdrawalSubsidy.relayedExit.t.sol) sends each withdrawal and refund through the withdrawal executor, and calibrates `EXIT_PATH_GAS`.

Forge can make the storage of an account cold again, but not the account. Thus each check sends its transaction before any other step of the test touches the accounts of that transaction. Forge counts the refund of a storage slot from the start of the test, so `setUp` gives tokens to each account that the transaction touches.

The unit tests read a mock price feed, which uses less gas than the Chainlink feed. [DepositSubsidy.executorPath.fork.t.sol](../../test/fork/DepositSubsidy.executorPath.fork.t.sol) and [PlainWithdrawalSubsidy.relay.fork.t.sol](../../test/fork/PlainWithdrawalSubsidy.relay.fork.t.sol) make the same checks with mainnet DAI and the Chainlink ETH/USD feed. The deposit fork test also relays USDC and USDT sweeps, which swap to DAI through the Curve 3pool.

The `e2e_deposit_subsidy`, `e2e_withdrawal_subsidy` and `e2e_refund_subsidy` ladders check each payment against the gas in the receipt of its relayer transaction.

### Gas refunds

No contract can read the EIP-3529 refund of its transaction. Thus each subsidy subtracts a constant for each slot that its transaction clears or restores. The tests in [Measurement](#measurement) compare these constants with the refund that forge counts.

The subsidies do not subtract a refund of 4,800 gas in three cases. In these cases, `subsidyGas` can be more than `gasUsed`, which [Why farming is prevented](../../../engineering-design-docs/subsidy.md#why-farming-is-prevented) does not allow:
- The payment that empties a subsidy's balance. This occurs once for each top-up.
- The exit that empties the portal's balance. This occurs once until deposits fill the portal again.
- A metadata update that clears a field of the user record. This occurs for each cleared field.
- A user op that clears storage, for example the slots of a passkey that it replaces. No test limits this case. A passkey replacement in [UserOpSIPA.t.sol](../../test/periphery/UserOpSIPA.t.sol) has a `subsidyGas` that is approximately 118,000 gas more than its `gasUsed`.

`UpdateMetadataSIPAClearedFieldsTest` in [UpdateMetadataSIPA.t.sol](../../test/periphery/UpdateMetadataSIPA.t.sol) relays the cheapest known form of this update: it clears every field that the registry lets it clear, with a k1 signature and no name-portal message. A cheaper update makes these refunds a larger part of `subsidyGas`. The test checks that:
- `subsidyGas` is at most these refunds more than `gasUsed`.
- A farmer who relays this update loses money at the worst gas price, with `targetRelayerProfit` 0.1 DAI and `maxSubsidyPerOperation` 12 DAI. At this gas price, `maxSubsidyPerOperation` starts to limit the subsidy. Below it, the farmer's gain increases with the gas price. Above it, the gain decreases.

The margin is small. The test fails at `maxSubsidyPerOperation` 13 DAI or at `targetRelayerProfit` 0.117 DAI. Before you increase either value, set the new value in the test. A new registry or controller (`NameRegistry.updateAccountMetadataRegistry`) can let an update clear more fields. Before you bind one, run this test against it.

## Subsidy gas ceilings

The ceilings in [DepositSubsidy.sol](./DepositSubsidy.sol) and [PlainWithdrawalSubsidy.sol](./PlainWithdrawalSubsidy.sol) limit `subsidyGas`. Below its ceiling, the meter prices an operation. Keep the deposit, registration and exit ceilings, the deploy allowance and the USDC and USDT hops between the chain cost of a representative cold operation and 10% above that cost. For an exit, the representative operation is the most expensive honest exit of its flow: a withdrawal with an Outbox path of 20 levels, a frozen-notes refund of the most notes, and each deposit refund.

Each calibration test adds a chain-cost offset to the gas that forge counts:
- [DepositSubsidy.executorPath.t.sol](../../test/periphery/DepositSubsidy.executorPath.t.sol) calibrates the deposit ceiling and the deploy allowance against a relayer transaction. Its offset, `HARNESS_TO_CHAIN_RELAY`, comes from the receipts of the `e2e_deposit_subsidy` ladder.
- [DepositSubsidy.executorPath.fork.t.sol](../../test/fork/DepositSubsidy.executorPath.fork.t.sol) calibrates the USDC and USDT hops against relayer transactions that swap through the 3pool: the deposit ceiling and each hop against a resweep, and with the deploy allowance against a first sweep. Its offset, `FORK_TO_CHAIN_RELAY`, is the chain cost of the resweep that `DepositSubsidy.executorPath.t.sol` calibrates the deposit ceiling against, less the gas of the same DAI relayer transaction on the fork.
- [PlainWithdrawalSubsidy.relayedExit.t.sol](../../test/periphery/PlainWithdrawalSubsidy.relayedExit.t.sol) calibrates the exit ceilings against a relayer transaction, with the gas of the real refund verifiers. Its offset, `HARNESS_TO_CHAIN_WITHDRAWAL_RELAY`, is the `gas used` that the `e2e_withdrawal_subsidy` ladder logs for a subsidized relay with a path of 5 levels, less the forge gas of the withdrawal at the shallowest path.
- [DepositSubsidy.sweepGas.t.sol](../../test/periphery/DepositSubsidy.sweepGas.t.sol) calibrates the registration ceiling against a direct registration sweep. Its offset, `HARNESS_TO_CHAIN` in [SweepGasFixture.sol](../../test/periphery/SweepGasFixture.sol), adds the gas that the deployed contracts use and the test mocks do not. The test also checks that the meter, not the ceiling, prices a cheap relayer transaction.
- [UpdateMetadataSIPA.t.sol](../../test/periphery/UpdateMetadataSIPA.t.sol) checks that a metadata update is below its ceiling.
- [UserOpSIPA.t.sol](../../test/periphery/UserOpSIPA.t.sol) checks that a passkey rotation is below the user op ceiling, and that the ceiling is at most 10% above the chain cost of an add-passkey rotation.
- [SIPA.stableSweep.fork.t.sol](../../test/fork/SIPA.stableSweep.fork.t.sol) measures the USDC and USDT swap allowances on the pinned mainnet fork. The subsidy adds them to the base ceiling.

Calibrate again when the gas of an operation changes.

## Withdrawal subsidy executors

The withdrawal subsidy accepts each executor that runs the `OperationExecutor` code that the subsidy was built with (`OPERATION_EXECUTOR_CODEHASH`). The `OperationExecutor` has no immutables, so the subsidy pays the relays of every channel's executor, and a bridge needs no channel when it deploys. When the code of the `OperationExecutor` changes, the new executor has another code hash, so the existing withdrawal subsidies reject its relays.

The Sky withdrawal executor deploys a `PlainWithdrawalSubsidy` as a placeholder until a Sky subsidy exists. It sets the accepted code hash to zero, which no caller has, so the subsidy rejects every relay. The gas ceilings and meter constants are calibrated for the plain withdrawal executor and do not apply to a Sky exit.

A refund broadcast names its executor as the tip recipient, so a relayer executes it only through that executor. The client can broadcast it again for the new executor with the same proof and TEE signature.
