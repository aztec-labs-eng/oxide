# Periphery contracts

## Deposit subsidy pricing

[DepositSubsidy.sol](./DepositSubsidy.sol) pays the relayer of a sweep what the sweep's transaction costs, plus a fixed profit, less the sweep fee that the user pays. The aim is that a relayer at its break-even floor always settles a sweep while the pot has funds and the cap does not bind, and that no one can make a profit from the subsidy by sending sweeps to themselves.

A relayer transaction is a sweep that a relayer sends from a code-free EOA through the bound `OperationExecutor`, with the executor as the sweep's fee recipient and the subsidy's token as the payout. The Oxide relayer sends each sweep in this way. A code-free EOA makes one call in each transaction, so a relayer transaction carries one sweep.

- **Gas price.** The subsidy pays the gas price of the transaction, up to the base fee plus `MAX_PRIORITY_FEE_WEI` (0.1 gwei). The relayer caps its tip at the same value, so it is paid for all of its tip.
- **Gas.** The subsidy pays only a relayer transaction, and it pays for the whole transaction: the intrinsic gas, the calldata, the executor, the SIPA deploy and sweep, and the payout, less the gas refunds that the transaction earns. Any other caller (a contract, a batch, a delegated EOA, a direct call to the subsidy) can still sweep through the subsidy. The SIPA pays it the sweep fee, and the subsidy pays it nothing.
- **Price feed.** When the subsidy pays a sweep, it reads the ETH/USD feed before its measurement stops, so it pays the real cost of the read. The Chainlink feed on mainnet costs more to read than the mock feed in the tests, so a constant cannot hold this cost. A sweep that the subsidy does not pay does not read the feed.
- **Profit.** The subsidy adds `targetRelayerProfit` on top of the gas, but never more than the sweep fee. Thus the subsidy never pays more than the gas cost, and a user who sends their own sweep gets back at most the gas they paid.
- **Limits.** One payment is at most `maxSubsidyPerOperation` and at most the pot balance. A sweep that credits less than `minCreditedAmount` to L2 gets no subsidy. The gas ceilings below bound the priced gas. If the relayer holds none of the token, the executor's payout to the relayer writes a new balance (20,000 gas) instead of changing one (2,900 gas). The subsidy adds the difference, `FRESH_BALANCE_GAS`, on top of the ceiling, because the write is outside the sweep.

### Gas refunds

The EVM gives back part of the gas of some storage writes at the end of the transaction (EIP-3529). No contract can read this refund, so the subsidy cannot measure it: `gasleft()` shows the gas before the refund. If the subsidy did not subtract the refunds, it would pay for gas that the relayer gets back. On a sweep of the subsidy's token, the refunds are 44,600 gas, which is close to one fifth of a relayer transaction. Each relayer would get this gas on top of its profit. A farmer could also make a profit from the pot, because the refunds are more than the gas to fund a resweepable SIPA again in a batch transfer.

Thus the subsidy subtracts the refund of each storage slot that the sweep clears or restores. EIP-3529 has three refund values:

- `CLEARED_SLOT_REFUND` (4,800): a slot that held a value at the start of the transaction is zero at the end.
- `RESTORED_ZERO_SLOT_REFUND` (19,900): a slot that was zero at the start of the transaction gets a value and goes back to zero.
- `RESTORED_SLOT_REFUND` (2,800): a slot that held a value at the start of the transaction changes and goes back to that value.

The subsidy subtracts the refunds of these slots:

- The SIPA's balance of the subsidy's token: `CLEARED_SLOT_REFUND` if the SIPA held the token before the sweep, `RESTORED_ZERO_SLOT_REFUND` if a swap brought the token in.
- The SIPA's allowance to the portal, which the portal spends in full: `RESTORED_ZERO_SLOT_REFUND`.
- On a USDC or USDT sweep, the SIPA's balance of that token (`CLEARED_SLOT_REFUND`), and its allowance to the 3pool, which the pool spends in full (`RESTORED_ZERO_SLOT_REFUND`).
- The executor's balance, which gets the fee and the subsidy and pays them out: `RESTORED_ZERO_SLOT_REFUND` if the executor held none of the token, `RESTORED_SLOT_REFUND` if it held some. The executor tells the subsidy which case applies. Anyone can send the executor some of the token, and the executor never pays out its start balance, so the subsidy cannot assume that the balance is zero.

The subsidy limits the sum to one fifth of the transaction's gas, as the EVM does.

The subsidy does not subtract two refunds: the payment that empties the pot (4,800 gas, once), and a metadata update that clears a field that an earlier update set (4,800 gas for each slot). Each one lets a payment be up to that much gas above the transaction's net cost. A farmer cannot use them: the pot empties once, and each cleared field needs an earlier sweep that costs the farmer its fee less the profit.

[DepositSubsidy.executorPath.t.sol](../../test/periphery/DepositSubsidy.executorPath.t.sol) sends each kind of relayer transaction from a code-free EOA through the real `OperationExecutor`, `DepositSubsidy`, SIPA and portal. Forge reports the gas that the call used and the refund that the EVM counted. The test adds the intrinsic gas and the calldata gas, and subtracts the refund, up to one fifth of the gas, as a transaction receipt does. It checks that the subsidy's price is at or below that figure, and at most 2,000 gas below it. Thus the test compares the subsidy's refund constants with the refund that the EVM counts. Each check sends its transaction before anything else in the test touches the accounts of the transaction, because forge can make storage cold again but not an account. The test also calibrates `EXECUTOR_PATH_GAS`, and checks that the subsidy pays nothing to any other caller. [DepositSubsidy.executorPath.fork.t.sol](../../test/fork/DepositSubsidy.executorPath.fork.t.sol) makes the same checks for a resweep and a first sweep on the pinned mainnet fork, with mainnet DAI and the Chainlink ETH/USD feed. The `e2e_deposit_subsidy` ladder checks each subsidy against the gas in the receipt of its settlement.

## Withdrawal subsidy pricing

[WithdrawalSubsidy.sol](./WithdrawalSubsidy.sol) pays the relayer of a withdrawal or a refund for the gas above a start price. The user's tip pays the gas below the start price.

- **Relayer transactions.** The subsidy pays a withdrawal only in a relayer transaction: a code-free EOA sends it through the bound `OperationExecutor`, with the executor as the tip recipient and the subsidy's token as the payout, as for a deposit. A direct call to the portal, or a withdrawal that a contract or a delegated EOA sends, still lands, and the subsidy pays it nothing. The subsidy pays at most one withdrawal in each transaction. The portal calls the subsidy through the withdrawal executor, so the subsidy cannot see the target of the `OperationExecutor`, and a target contract could call `withdraw` more than once. Refunds keep the older rule: the subsidy pays any tip recipient, because users send refunds directly to the portal.
- **Gas.** For a withdrawal, the subsidy prices a fixed model, `WITHDRAWAL_TX_GAS`, plus the gas of its relayer check and of its own read of the ETH/USD feed, which it measures together. The model is the gas of a withdrawal that a code-free EOA relays through the `OperationExecutor`, as the Oxide relayer does. In that withdrawal, the portal takes the FPC funding cut, the recipient gets a new balance, the relayer and the FPC funder already hold the token, and the message is the only one that its Outbox epoch consumes. The Chainlink feed on mainnet costs about 9,900 gas more to read than the mock feed in the tests, so the model does not include the read.
- **Gas price.** The subsidy pays the gas price of the transaction, up to the base fee plus `MAX_PRIORITY_FEE_WEI` (0.1 gwei), less the start price of the flow.
- **Tip.** The tip pays the gas below the start price, and any part of the cost that the cap does not pay. A user who wants a fast exit when gas is high must tip more.
- **Limits.** One payment is at most `maxSubsidy` of the flow and at most the pot balance.
- **Cheaper withdrawals.** The subsidy pays the model to a relayer transaction that uses less gas: a recipient that already holds the token, a later message in an epoch, or a zero amount, which pays no FPC funding cut. These are ordinary relayer transactions, so the relayer check cannot tell them apart. `maxSubsidy` limits each of these payments. A subsidy that measured the whole transaction, as the deposit subsidy does, would close this gap. A withdrawal of the model's shape on mainnet DAI is priced about 140 gas above the gas that it uses, because DAI transfers cost less gas than the transfers of the test token. The start price takes much more gas than this off each payment.

[WithdrawalSubsidy.modeledTxGas.t.sol](../../test/periphery/WithdrawalSubsidy.modeledTxGas.t.sol) relays a withdrawal of the model's shape. It checks that the subsidy prices at most the chain gas of the withdrawal and at most 500 gas less. The chain gas is the forge measurement plus a fixed correction, which comes from the receipts of the `e2e_withdrawal_subsidy` ladder. [WithdrawalSubsidy.relay.fork.t.sol](../../test/fork/WithdrawalSubsidy.relay.fork.t.sol) relays the same withdrawal on the pinned mainnet fork, with mainnet DAI and the Chainlink feed, and checks that the price is within 500 gas of the chain gas. The models of the refund flows stay at or below the gas of the cheapest direct refund. [WithdrawalSubsidy.farmSafety.t.sol](../../test/periphery/WithdrawalSubsidy.farmSafety.t.sol) sends withdrawals through the real portal, Outbox and executors, and checks that a direct call, a contract caller and a delegated EOA get no subsidy, and that a batch gets one.

## Subsidy gas ceilings

The ceilings in [DepositSubsidy.sol](./DepositSubsidy.sol) bound gas reimbursement while covering typical operations. Keep each base ceiling between the estimated chain cost of a representative cold relayer transaction and 10% above that cost. Use measured gas to price operations that fall below the ceiling.

Calibration must reflect chain cost for each materially different authorization path. [DepositSubsidy.executorPath.t.sol](../../test/periphery/DepositSubsidy.executorPath.t.sol) calibrates the deposit ceiling and the deploy allowance against the gas of a relayer transaction. Its chain-cost correction comes from the receipts of the `e2e_deposit_subsidy` ladder. [DepositSubsidy.sweepGas.t.sol](../../test/periphery/DepositSubsidy.sweepGas.t.sol) calibrates the registration ceiling against the cost of a direct registration sweep, which the subsidy does not pay, and checks that the meter, not the ceiling, prices a cheap relayer transaction. The chain-cost correction in [SweepGasFixture.sol](../../test/periphery/SweepGasFixture.sol) accounts for test mocks being cheaper than deployed contracts. Recalibrate when operation costs change.

USDC and USDT swap allowances cover the additional cost of conversion and are added to the base ceiling. They are measured separately by the pinned mainnet fork tests in [SIPA.stableSweep.fork.t.sol](../../test/fork/SIPA.stableSweep.fork.t.sol).
