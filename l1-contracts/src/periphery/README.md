# Periphery contracts

## Subsidy gas ceilings

The ceilings in [DepositSubsidyManager.sol](./DepositSubsidyManager.sol) bound gas reimbursement while covering typical operations. Each base ceiling must cover a representative standalone cold operation and stay within 10% of its measured chain cost. Cheaper operations must be priced below the ceiling using measured gas.

Calibration must reflect standalone chain cost for each materially different authorization path. [DepositSubsidyManager.sweepGas.t.sol](../../test/periphery/DepositSubsidyManager.sweepGas.t.sol) is the canonical executable calibration and policy test. The chain-cost correction in [SweepGasFixture.sol](../../test/periphery/SweepGasFixture.sol) accounts for test mocks being cheaper than deployed contracts. Recalibrate when operation costs change.

USDC and USDT swap allowances cover the additional cost of conversion and are added to the base ceiling. They are measured separately by the pinned mainnet fork tests in [SIPA.stableSweep.fork.t.sol](../../test/fork/SIPA.stableSweep.fork.t.sol).
