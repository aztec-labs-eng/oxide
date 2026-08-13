import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { MNEMONIC } from '@aztec/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { retryUntil } from '@aztec/foundation/retry';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxideTippedWithdrawalProcessor, OxideTippedWithdrawalProcessorConfig } from '@oxide/atlatl-oxide/index.js';
import { deployOperationExecutor } from '@oxide/l1-contracts';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js/chainlink_price_oracle.js';
import { type QueuedL1TxUtils, createQueuedL1TxUtils } from '@atlatl/atlatl-js/queued_l1_tx_utils.js';
import { InMemoryWithdrawalJobStore } from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import { jest } from '@jest/globals';
import type { Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { FEED_ANSWER } from './test_utils/price_feed_stub.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;

// The tip-test portal runs with a nonzero FPC funding cut so the processors' policyData predictions are
// exercised against the portal's skimmed payout.
const FPC_FUNDING_CUT = 25n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

// Distinct mnemonic indices for the two competing processors (tip test), the single profit-test processor, and
// the minPayout-test processor, so their L1 reward addresses differ.
const PROCESSOR_ADDRESS_INDICES = [50, 51];
const PROFIT_PROCESSOR_ADDRESS_INDEX = 52;
const MIN_PAYOUT_PROCESSOR_ADDRESS_INDEX = 53;

// Subsidy test: the manager starts paying from a zero gas price, so it reimburses the whole modeled gas of the
// batch and the processor is left with its tip. That is the manager's most generous setting and therefore the
// tightest test of the property that matters — it must never reimburse more gas than the transaction burnt.
// The tip is large relative to the gas cost, so the modeling slack the operator absorbs stays well inside the
// 1% band the assertion allows.
const PROCESSOR_TIP_TOKEN = 1_000n * 10n ** 18n;
const PROFIT_DEPOSIT_AMOUNT = 2_000n * 10n ** 18n;
// A kick-in price of 0 makes the manager pay from the first wei of gas. The caps are far above what a test
// batch's gas is worth, so the clamp never binds and the excess-over-kick-in term is what prices the quote.
const SUBSIDY_PRICING = {
  withdrawalSubsidyStartPriceWei: 0n,
  proverClaimSubsidyStartPriceWei: 0n,
  maxSubsidyPerWithdrawal: 100_000n * 10n ** 18n,
  maxSubsidyPerProverClaim: 100_000n * 10n ** 18n,
};
const SUBSIDY_BUDGET = 1_000_000n * 10n ** 18n;
// Derived from the chain's feed answer so the rate the manager reimburses gas at and the rate the chain prices it
// at describe the same world: 1 token == 1 USD.
const TOKEN_WEI_PER_ETH = FEED_ANSWER * 10n ** 10n;
// The manager reimburses at most `basefee + MAX_PRIORITY_FEE_WEI` (0.1 gwei), so a relayer that bids a priority fee
// above that pays the excess itself — by design, since an uncapped priority fee is how a farmer would drain the
// subsidy. This suite's anvil carries a ~1000 wei basefee but a fee history the estimator reads as ~100 gwei, so
// left alone the processor bids three orders of magnitude past the cap and the shortfall it eats swamps the
// modeling slack the profit test is there to measure. Capping the max fee at the manager's own ceiling keeps the
// bid inside the reimbursed band, which is where a relayer that wants its gas paid runs anyway.
const PROFIT_TX_UTILS_CONFIG = {
  maxGwei: 0.1,
};

const MIN_PAYOUT_TX_UTILS_CONFIG = {
  minimumPriorityFeePerGas: 30,
};
const MIN_PAYOUT_PROCESSOR_TIP = 15n * 10n ** 17n;
const MIN_PAYOUT_DEPOSIT_AMOUNT = 2_000n * 10n ** 18n;
const MIN_PAYOUT_WITHDRAW_AMOUNT = 1_500n * 10n ** 18n;

describe('e2e_atlatl_oxide_processor', () => {
  let rollupSetup: RollupSetup;
  let aztecNode: AztecNode;
  let l1RpcUrls: string[];

  let factory: PortalFactory;
  let alice: AztecAddress;
  let portal: Portal;
  let initiation: Awaited<ReturnType<Portal['withdraw']>>;
  const processors: OxideTippedWithdrawalProcessor[] = [];
  const processorAddresses: EthAddress[] = [];
  // The fixed-profit-subsidy test runs its own portal (manager configured to reimburse gas + pay a fixed
  // profit) and a single processor, sharing the same rollup as the tip test.
  let profitPortal: Portal;
  let profitProcessor: OxideTippedWithdrawalProcessor;
  let profitL1TxUtils: QueuedL1TxUtils;
  let profitProcessorAddress: EthAddress;
  // The frozen-withdrawal test runs its own portal + processor, started only after the freeze.
  let frozenProcessor: OxideTippedWithdrawalProcessor | undefined;
  // OperationExecutor every processor submits its batches through; deployed once for all portals.
  let operationExecutor: EthAddress;
  let priceOracle: ChainlinkPriceOracle;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  const createProcessor = (
    portalUnderTest: Portal,
    l1TxUtils: QueuedL1TxUtils,
    overrides: Partial<OxideTippedWithdrawalProcessorConfig> = {},
  ): Promise<OxideTippedWithdrawalProcessor> =>
    OxideTippedWithdrawalProcessor.create({
      node: aztecNode,
      poolAddress: portalUnderTest.pool.address,
      portalAddress: portalUnderTest.portal.address,
      subsidyManagerAddress: portalUnderTest.withdrawalSubsidyManagerAddress,
      operationExecutor,
      teeSigner: portalUnderTest.signer,
      l1TxUtils,
      priceOracle,
      allowUnprofitable: false,
      // Poll quickly so the test finalizes without waiting on the production cadence.
      txSourceOptions: { pollingIntervalMS: 500 },
      profitManagerOptions: { intervalMs: 500 },
      onError: error => logger.error(`Processor error: ${error}`),
      ...overrides,
    });

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    ({
      aztecNode,
      config: { l1RpcUrls },
    } = rollupSetup.context);

    factory = new PortalFactory(rollupSetup);
    [alice] = rollupSetup.context.accounts;

    const l1Client = rollupSetup.context.deployL1ContractsValues.l1Client;
    operationExecutor = await deployOperationExecutor(l1Client);
    priceOracle = new ChainlinkPriceOracle(l1Client, { chainId: BigInt(l1Client.chain!.id) });

    // Tip test: an unconfigured withdrawal subsidy manager (quotes no subsidy), so a processor's reward is exactly
    // the tip.
    portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT, fpcFundingCut: FPC_FUNDING_CUT });

    // Two independent processors, each with its own funded L1 reward address.
    const l1Signers = PROCESSOR_ADDRESS_INDICES.map(addressIndex =>
      createExtendedL1Client(l1RpcUrls, mnemonicToAccount(MNEMONIC, { addressIndex }), foundry),
    );
    for (const l1Signer of l1Signers) {
      const address = EthAddress.fromString(l1Signer.account.address);
      processorAddresses.push(address);
      await rollupSetup.context.ethCheatCodes.setBalance(address, 10n ** 20n);
    }

    logger.info('Starting two competing OxideTippedWithdrawalProcessors');
    for (const l1Signer of l1Signers) {
      // Which of the two processors captures the tip is what this portal's test is about, not whether the tip
      // covers gas — these tips are a few base units against a real settlement cost. `allowUnprofitable` is the
      // production flag that says exactly that: it zeroes the selection price and the publisher's minPayout.
      processors.push(await createProcessor(portal, createQueuedL1TxUtils(l1Signer), { allowUnprofitable: true }));
    }
    await Promise.all(processors.map(p => p.start()));

    // Profit test: a withdrawal subsidy manager that reimburses the batch's modeled gas, on its own portal with
    // a single processor.
    profitPortal = await factory.deployPortal({
      mintAmount: PROFIT_DEPOSIT_AMOUNT,
      subsidyPricing: SUBSIDY_PRICING,
      subsidyBudget: SUBSIDY_BUDGET,
    });
    const profitL1Signer = createExtendedL1Client(
      l1RpcUrls,
      mnemonicToAccount(MNEMONIC, { addressIndex: PROFIT_PROCESSOR_ADDRESS_INDEX }),
      foundry,
    );
    profitProcessorAddress = EthAddress.fromString(profitL1Signer.account.address);
    await rollupSetup.context.ethCheatCodes.setBalance(profitProcessorAddress, 10n ** 20n);
    profitL1TxUtils = createQueuedL1TxUtils(profitL1Signer, undefined, PROFIT_TX_UTILS_CONFIG);
    profitProcessor = await createProcessor(profitPortal, profitL1TxUtils);
    await profitProcessor.start();

    logger.info('Alice deposits into both portals');
    for (const [p, amount] of [
      [portal, DEPOSIT_AMOUNT],
      [profitPortal, PROFIT_DEPOSIT_AMOUNT],
    ] as const) {
      const sharedSecretSalt = Fr.random();
      const { event } = await p.deposit(alice, amount, sharedSecretSalt);
      // The event amount is the L2-credited amount: the sent amount minus the portal's FPC funding cut.
      const { leafIndex: messageLeafIndex, messageKey, amount: creditedAmount } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await p.storeDeposit(alice, creditedAmount, sharedSecretSalt, messageLeafIndex);
    }
  }, TIMEOUT);

  afterAll(async () => {
    await Promise.all(
      [...processors, profitProcessor, frozenProcessor]
        .filter((p): p is OxideTippedWithdrawalProcessor => p !== undefined)
        .map(p => p.stop()),
    );
    await rollupSetup.teardown();
  });

  it(
    'finalizes the withdrawal and pays the processor tip to exactly one of two competing processors',
    async () => {
      const recipientBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      const processorBefore = await Promise.all(processorAddresses.map(a => portal.getPublicTokenBalance(a)));

      // First withdrawal

      const withdrawnAmount0 = 400n;
      const processorTip0 = 70n;
      const proverTip0 = 20n;

      logger.info(`Alice initiates a withdraw with processorTip=${processorTip0}, proverTip=${proverTip0}`);
      initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, withdrawnAmount0, processorTip0, proverTip0);
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      logger.info('Polling until the recipient is paid (withdrawal finalized through the Pool)');
      await retryUntil(
        async () => (await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) > recipientBefore,
        'withdrawal finalized',
        120,
        1,
      );

      const recipientAfter0 = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      expect(recipientAfter0 - recipientBefore).toBe(withdrawnAmount0 - processorTip0 - proverTip0 - FPC_FUNDING_CUT);

      // Exactly one processor settled the batch and collected the processor tip; the other settled nothing.
      const processorAfter0 = await Promise.all(processorAddresses.map(a => portal.getPublicTokenBalance(a)));
      const balanceIncrements0 = processorAfter0.map((balance, i) => balance - processorBefore[i]);
      expect(balanceIncrements0).toContain(processorTip0);
      expect(balanceIncrements0).toContain(0n);

      // The batch settled through the OperationExecutor, which forwards the full payout: the tip landed on the
      // processor EOA (asserted above) and nothing stuck to the executor.
      expect(await portal.getPublicTokenBalance(operationExecutor)).toBe(0n);

      // Stop the processor that claimed the tip. So the other processor can claim the tip next time.
      const processorWithTip = balanceIncrements0[0] ? processors[0] : processors[1];
      await processorWithTip.stop();

      // Second withdrawal

      const withdrawnAmount1 = 300n;
      const processorTip1 = 50n;
      const proverTip1 = 60n;

      logger.info(`Alice initiates a withdraw with processorTip=${processorTip1}, proverTip=${proverTip1}`);
      initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, withdrawnAmount1, processorTip1, proverTip1);
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      logger.info('Polling until the recipient is paid (withdrawal finalized through the Pool)');
      await retryUntil(
        async () => (await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) > recipientAfter0,
        'withdrawal finalized',
        120,
        1,
      );

      const recipientAfter1 = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      expect(recipientAfter1 - recipientAfter0).toBe(withdrawnAmount1 - processorTip1 - proverTip1 - FPC_FUNDING_CUT);

      // Each processor collected exactly one tip.
      const processorAfter1 = await Promise.all(processorAddresses.map(a => portal.getPublicTokenBalance(a)));
      const balanceIncrements1 = processorAfter1.map((balance, i) => balance - processorBefore[i]);
      expect(balanceIncrements1).toContain(processorTip0);
      expect(balanceIncrements1).toContain(processorTip1);

      // Third withdrawal

      const withdrawnAmount2 = 100n;
      const processorTip2 = 9n;
      const proverTip2 = 8n;

      logger.info(`Alice initiates a withdraw with processorTip=${processorTip2}, proverTip=${proverTip2}`);
      initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, withdrawnAmount2, processorTip2, proverTip2);
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      logger.info('Polling until the recipient is paid (withdrawal finalized through the Pool)');
      await retryUntil(
        async () => (await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) > recipientAfter1,
        'withdrawal finalized',
        120,
        1,
      );

      const recipientAfter2 = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      expect(recipientAfter2 - recipientAfter1).toBe(withdrawnAmount2 - processorTip2 - proverTip2 - FPC_FUNDING_CUT);

      // The remaining processor can continue to process withdrawals and claim the tip.
      const processorAfter2 = await Promise.all(processorAddresses.map(a => portal.getPublicTokenBalance(a)));
      const balanceIncrements2 = processorAfter2.map((balance, i) => balance - processorBefore[i]);
      expect(balanceIncrements2).toContain(processorTip0);
      expect(balanceIncrements2).toContain(processorTip1 + processorTip2);

      // The FPC funder accrued one cut for the deposit and one per finalized withdrawal.
      expect(await portal.getPublicTokenBalance(portal.fpcFunderAddress)).toBe(4n * FPC_FUNDING_CUT);
    },
    TIMEOUT,
  );

  it(
    'keeps its tip after the subsidy reimburses the settlement tx, and never more',
    async () => {
      const l1Client = rollupSetup.context.deployL1ContractsValues.l1Client;
      const recipient = profitProcessorAddress.toString() as Hex;

      const sendSpy = jest.spyOn(profitL1TxUtils, 'sendAndMonitorTransactionWithGasPrice');

      const tokenBefore = await profitPortal.getPublicTokenBalance(profitProcessorAddress);
      const ethBefore = await l1Client.getBalance({ address: recipient });

      const withdrawnAmount = PROCESSOR_TIP_TOKEN + 400n;
      const processorTip = PROCESSOR_TIP_TOKEN;
      const proverTip = 5n;
      logger.info(`Alice initiates a profit-test withdraw with processorTip=${processorTip}, proverTip=${proverTip}`);
      const init = await profitPortal.withdraw(alice, BOB_L1_RECIPIENT, withdrawnAmount, processorTip, proverTip);
      await rollupSetup.waitForReceiptProven(init.receipt);

      logger.info('Polling until the profit-test processor is paid');
      await retryUntil(
        async () => (await profitPortal.getPublicTokenBalance(profitProcessorAddress)) > tokenBefore,
        'processor paid',
        120,
        1,
      );

      expect(sendSpy).toHaveBeenCalledTimes(1);

      const tokensReceived = (await profitPortal.getPublicTokenBalance(profitProcessorAddress)) - tokenBefore;
      // The executor forwarded the whole payout (tip + subsidy) to the processor EOA and kept nothing.
      expect(await profitPortal.getPublicTokenBalance(operationExecutor)).toBe(0n);
      // Everything the processor's reward address spent on L1 in the window is the settlement tx's gas (its only
      // L1 tx), priced into tokens at the manager's token/ETH rate — the same rate the subsidy reimburses at.
      const ethPaid = ethBefore - (await l1Client.getBalance({ address: recipient }));
      const txPriceInTokens = (ethPaid * TOKEN_WEI_PER_ETH) / 10n ** 18n;
      const profit = tokensReceived - txPriceInTokens;

      const shortfallPct = (Number(PROCESSOR_TIP_TOKEN - profit) / Number(PROCESSOR_TIP_TOKEN)) * 100;
      logger.info(
        `[profit] received=${tokensReceived} txPrice=${txPriceInTokens} profit=${profit} ` +
          `tip=${PROCESSOR_TIP_TOKEN} (1-profit/tip=${shortfallPct.toFixed(3)}%)`,
      );

      // The subsidy paid the gas on top of the tip, so the processor received strictly more than the tip.
      expect(tokensReceived).toBeGreaterThan(PROCESSOR_TIP_TOKEN);
      // The subsidy can never exceed what the transaction really cost: the manager's gas constants sit below
      // the measured values so the model can never exceed a farmer's real spend. The processor therefore ends
      // up with its tip and not a base unit more, whatever the subsidy paid.
      expect(profit).toBeLessThanOrEqual(PROCESSOR_TIP_TOKEN);
      // It keeps nearly all of it: the deliberate modeling slack plus rounding stays inside 1% here.
      expect(profit * 100n).toBeGreaterThanOrEqual(PROCESSOR_TIP_TOKEN * 99n);
    },
    TIMEOUT,
  );

  it(
    'defers a batch whose quoted payout is below the executor minPayout, submitting nothing',
    async () => {
      // Own portal + processor, withdrawals and prover claims priced by the suite's real oracle. The processor floors its priority
      // fee far above the chain's, so its break-even minPayout sits well above the price the batch is selected
      // at, and a tip in between is handed to the publisher and then declined by it.
      const minPayoutPortal = await factory.deployPortal({ mintAmount: MIN_PAYOUT_DEPOSIT_AMOUNT });
      const minPayoutSigner = createExtendedL1Client(
        l1RpcUrls,
        mnemonicToAccount(MNEMONIC, { addressIndex: MIN_PAYOUT_PROCESSOR_ADDRESS_INDEX }),
        foundry,
      );
      const minPayoutProcessorAddress = EthAddress.fromString(minPayoutSigner.account.address);
      await rollupSetup.context.ethCheatCodes.setBalance(minPayoutProcessorAddress, 10n ** 20n);
      const minPayoutStore = new InMemoryWithdrawalJobStore();
      const minPayoutTxUtils = createQueuedL1TxUtils(minPayoutSigner, undefined, MIN_PAYOUT_TX_UTILS_CONFIG);
      const minPayoutProcessor = await createProcessor(minPayoutPortal, minPayoutTxUtils, {
        createStore: () => minPayoutStore,
      });
      await minPayoutProcessor.start();

      try {
        const sharedSecretSalt = Fr.random();
        const { event } = await minPayoutPortal.deposit(alice, MIN_PAYOUT_DEPOSIT_AMOUNT, sharedSecretSalt);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);
        await minPayoutPortal.storeDeposit(alice, MIN_PAYOUT_DEPOSIT_AMOUNT, sharedSecretSalt, messageLeafIndex);

        const effectiveGasPriceWei = await rollupSetup.context.deployL1ContractsValues.l1Client.getGasPrice();
        const { maxFeePerGas } = await minPayoutTxUtils.getGasPrice();
        logger.info(
          `[minPayout] tip=${MIN_PAYOUT_PROCESSOR_TIP} ` +
            `selectionCost~${await priceOracle.weiToUSD(300_000n * effectiveGasPriceWei)} ` +
            `minPayout~${await priceOracle.weiToUSD(300_000n * maxFeePerGas)}`,
        );

        logger.info('Alice initiates a minPayout-test withdraw whose tip cannot cover the executor minPayout');
        const init = await minPayoutPortal.withdraw(
          alice,
          BOB_L1_RECIPIENT,
          MIN_PAYOUT_WITHDRAW_AMOUNT,
          MIN_PAYOUT_PROCESSOR_TIP,
          20n,
        );
        await rollupSetup.waitForReceiptProven(init.receipt);

        logger.info('Polling until the executor minPayout sends the batch back to proven');
        // A staged candidate that reappears as proven was declined by the publisher's minPayout check: a submitted job
        // would have been deleted (consumed) or marked retrying instead.
        let sawCandidate = false;
        await retryUntil(
          async () => {
            const jobs = await minPayoutStore.getJobs();
            sawCandidate ||= jobs.some(job => job.status === 'candidate');
            return sawCandidate && jobs.some(job => job.status === 'proven');
          },
          'batch declined by executor minPayout',
          120,
          1,
        );

        // A minPayout miss is a price event, not a submission failure: the retry budget is untouched.
        const [deferred] = await minPayoutStore.getJobs();
        expect(deferred.retries).toBe(0);
        // Nothing was submitted: the recipient is unpaid and no payout moved to the processor or the executor.
        expect(await minPayoutPortal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
        expect(await minPayoutPortal.getPublicTokenBalance(minPayoutProcessorAddress)).toBe(0n);
        expect(await minPayoutPortal.getPublicTokenBalance(operationExecutor)).toBe(0n);
      } finally {
        await minPayoutProcessor.stop();
      }
    },
    TIMEOUT,
  );
});
