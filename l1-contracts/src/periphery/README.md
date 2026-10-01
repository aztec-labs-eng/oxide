# Periphery contracts

## Deposit subsidy pricing

[DepositSubsidy.sol](./DepositSubsidy.sol) pays the relayer of a sweep what the sweep's transaction costs, plus a fixed profit, less the sweep fee that the user pays. The aim is that a relayer at its break-even floor always settles a sweep while the pot has funds and the cap does not bind, and that no one can make a profit from the subsidy by sending sweeps to themselves.

- **Gas price.** The subsidy pays the gas price of the transaction, up to the base fee plus `MAX_PRIORITY_FEE_WEI` (0.1 gwei). The relayer caps its tip at the same value, so it is paid for all of its tip.
- **Gas.** For a relay that a code-free EOA sends to the bound `OperationExecutor`, with the executor as the sweep's fee recipient and the subsidy's token as the payout, the subsidy pays for the whole transaction: the intrinsic gas, the calldata, the executor, the SIPA deploy and sweep, and the payout, less the gas refunds that the transaction earns. Any other caller (a contract, a batch, a delegated EOA, a direct call to the subsidy) is paid for the sweep alone, less the largest refunds that its path can earn.
- **Profit.** The subsidy adds `targetRelayerProfit` on top of the gas, but never more than the sweep fee. Thus the subsidy never pays more than the gas cost, and a user who relays their own sweep gets back at most the gas they paid.
- **Limits.** One payment is at most `maxSubsidyPerOperation` and at most the pot balance. A sweep that credits less than `minCreditedAmount` to L2 gets no subsidy. The gas ceilings below bound the priced gas. A relay that pays a relayer who holds none of the token yet costs one more balance write, and the subsidy pays it on top of the ceiling, because the write is outside the sweep.

A sweep is not paid for these unpriced refunds: the payment that empties the pot (4,800 gas, once), and a metadata update that clears a field that an earlier update set (4,800 gas for each slot). Each one lets a payment be up to that much gas above the transaction's net cost. The subsidy does not price them, because a farmer cannot use them: the pot empties once, and each cleared field needs an earlier sweep that costs the farmer its fee less the profit.

[DepositSubsidy.executorPath.t.sol](../../test/periphery/DepositSubsidy.executorPath.t.sol) calibrates the gas that the subsidy prices outside the sweep against the transaction gas of each production-shaped relay, and checks that each other caller is paid for the sweep alone.

## Subsidy gas ceilings

The ceilings in [DepositSubsidy.sol](./DepositSubsidy.sol) bound gas reimbursement while covering typical operations. Keep each base ceiling between the estimated chain cost of a representative cold relay and 10% above that cost. A relay is the path that the subsidy pays for in full: a code-free EOA sends the sweep to the bound `OperationExecutor`. Use measured gas to price operations that fall below the ceiling.

Calibration must reflect chain cost for each materially different authorization path. [DepositSubsidy.executorPath.t.sol](../../test/periphery/DepositSubsidy.executorPath.t.sol) calibrates the deposit ceiling and the deploy allowance against the transaction gas of a relay. Its chain-cost correction comes from the receipts of the `e2e_deposit_subsidy` ladder. [DepositSubsidy.sweepGas.t.sol](../../test/periphery/DepositSubsidy.sweepGas.t.sol) calibrates the registration ceiling and checks that a caller other than a relay is paid less than its cost. The chain-cost correction in [SweepGasFixture.sol](../../test/periphery/SweepGasFixture.sol) accounts for test mocks being cheaper than deployed contracts. Recalibrate when operation costs change.

USDC and USDT swap allowances cover the additional cost of conversion and are added to the base ceiling. They are measured separately by the pinned mainnet fork tests in [SIPA.stableSweep.fork.t.sol](../../test/fork/SIPA.stableSweep.fork.t.sol).
