# Periphery contracts

## Subsidy gas ceilings

[DepositSubsidyManager.sol](./DepositSubsidyManager.sol) defines the production gas ceilings and subsidy pricing. The gas meter subtracts a refund allowance from the measured sweep gas. The manager then uses the lower of that result and the applicable ceiling to price the subsidy. A ceiling is an upper bound, not a fixed gas payment.

Each base ceiling must cover a representative standalone cold operation and must be no more than 10% above its measured chain cost. A lower ceiling can limit payment for a typical operation. A much higher ceiling loses its value as a cost bound. Cheaper operations must remain below the ceiling so that the measured-gas meter determines their price.

[DepositSubsidyManager.sweepGas.t.sol](../../test/periphery/DepositSubsidyManager.sweepGas.t.sol) is the canonical executable example for measurement and ceiling selection. Its deposit and registration tests enforce both bounds:

```text
chainGas <= ceiling <= (chainGas * 110) / 100
```

Use integer division for the upper bound. Keep the direct lower-bound and upper-bound assertions and their specific failure messages. Also keep the cheap-operation checks: priced gas must be below both the ceiling and the measured cost.

### Calibration procedure

1. Prepare the state, fund the SIPA and subsidy manager, and construct the proofs and calldata before measurement. Complete any warm-up operations first. Include work that belongs to the submitted operation, such as account deployment during registration, in the measured call.
2. Use the real Inbox from [SweepGasFixture.sol](../../test/periphery/SweepGasFixture.sol). Prepare representative Inbox state before the measured sweep. A mock does not reproduce its gas cost.
3. Cool the relevant contracts, storage, and recipients after setup, as `_coolAll` does. The representative operation must have the cold access costs of a standalone transaction. Earlier test calls must not make it artificially cheap.
4. Submit only the target `sweepForSubsidy` call and read its gas measurement before another contract call. Use `_lastCallChainCost` from the fixture: it includes calldata gas, applies the refund limit, and adds `HARNESS_TO_CHAIN` to correct the test measurement to chain cost. Do not compare the raw test call cost directly with the ceiling.
5. Measure materially different authorization paths separately, including bootstrap-key and passkey paths where supported. Apply both ceiling bounds to each representative measurement. Check cheaper paths separately to confirm that the meter prices them below the ceiling.
6. Select a ceiling within the tested range. Repeat the measurements when changes affect the operation's gas cost.

### Stablecoin swap allowances

`SWEEP_GAS_SWAP_USDC_HOP` and `SWEEP_GAS_SWAP_USDT_HOP` are incremental swap allowances added to the base operation ceiling. Measure them separately from the standalone base operation. [SIPA.stableSweep.fork.t.sol](../../test/fork/SIPA.stableSweep.fork.t.sol) uses pinned mainnet state to compare steady-state USDC and USDT routes with direct DAI routes for deposits and registrations. Its checks require each allowance to cover the additional priced gas for the corresponding swap.
