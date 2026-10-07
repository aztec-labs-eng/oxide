# Periphery contracts

## Deposit subsidy

[DepositSubsidy.sol](./DepositSubsidy.sol) implements the [deposit subsidy](../../../engineering-design-docs/relayer.md#deposit-subsidy). This section tells where its gas figures come from and how the tests measure them.

### Measurement

Forge gives no transaction receipt. Thus the tests calculate the gas of a relayer transaction from `vm.lastCallGas`: the 21,000 base gas, plus the calldata gas, plus the gas of the call, less the refund, up to one fifth of that sum. The tests use this figure as `gasUsed`.

[DepositSubsidy.executorPath.t.sol](../../test/periphery/DepositSubsidy.executorPath.t.sol) sends each kind of relayer transaction through the real executor, subsidy, SIPA and portal. It checks that `subsidyGas` is at most `gasUsed`, and at most 2,000 gas (`UNDERPAY_TOLERANCE`) below it. This calibrates `EXECUTOR_PATH_GAS` and checks the refund constants. The difference is part of `unpricedGas` in [Why liveness holds](../../../engineering-design-docs/relayer.md#why-liveness-holds). The test logs both figures with `-vv`.

Forge can make the storage of an account cold again, but not the account. Thus each check sends its transaction before any other step of the test touches the accounts of that transaction.

The unit tests read a mock price feed, which uses less gas than the Chainlink feed. [DepositSubsidy.executorPath.fork.t.sol](../../test/fork/DepositSubsidy.executorPath.fork.t.sol) makes the same checks with mainnet DAI and the Chainlink ETH/USD feed. It reads pinned mainnet state from `test/fixtures/fork/`, so it needs no RPC. [repin.sh](../../test/fork/repin.sh) pins new state from `MAINNET_FORK_RPC_URL`.

The `e2e_deposit_subsidy` ladder checks each payment against the gas in the receipt of its settlement.

### Gas refunds

No contract can read the EIP-3529 refund of its transaction. Thus the subsidy subtracts a constant for each slot that a sweep clears or restores. The tests in [Measurement](#measurement) compare these constants with the refund that forge counts.

The subsidy does not subtract two refunds of 4,800 gas each. For these sweeps, `subsidyGas` can be more than `gasUsed` (see [Why no farming holds](../../../engineering-design-docs/relayer.md#why-no-farming-holds)):
- The payment that empties the subsidy's balance.
- Each field of the user record that a metadata update clears. One update can clear at most three fields: `l2Address`, `publicKey.y` and `resolverOperator`. This is 14,400 gas, or 2.8% of the 513,000 gas that [UpdateMetadataSIPA.t.sol](../../test/periphery/UpdateMetadataSIPA.t.sol) logs for a metadata update.

## Subsidy gas ceilings

The ceilings in [DepositSubsidy.sol](./DepositSubsidy.sol) limit `subsidyGas`. Below its ceiling, the meter prices an operation. Keep the deposit and registration ceilings, and the deploy allowance, between the chain cost of a representative cold operation and 10% above that cost.

Each calibration test adds a chain-cost offset to the gas that forge counts:
- [DepositSubsidy.executorPath.t.sol](../../test/periphery/DepositSubsidy.executorPath.t.sol) calibrates the deposit ceiling and the deploy allowance against a relayer transaction. Its offset, `HARNESS_TO_CHAIN_RELAY`, comes from the receipts of the `e2e_deposit_subsidy` ladder.
- [DepositSubsidy.sweepGas.t.sol](../../test/periphery/DepositSubsidy.sweepGas.t.sol) calibrates the registration ceiling against a direct registration sweep. Its offset, `HARNESS_TO_CHAIN` in [SweepGasFixture.sol](../../test/periphery/SweepGasFixture.sol), adds the gas that the deployed contracts use and the test mocks do not. The test also checks that the meter, not the ceiling, prices a cheap relayer transaction.
- [UpdateMetadataSIPA.t.sol](../../test/periphery/UpdateMetadataSIPA.t.sol) checks that a metadata update is below its ceiling.
- [SIPA.stableSweep.fork.t.sol](../../test/fork/SIPA.stableSweep.fork.t.sol) measures the USDC and USDT swap allowances on the pinned mainnet fork. The subsidy adds them to the base ceiling.

Calibrate again when the gas of an operation changes.
