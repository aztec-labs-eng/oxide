import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { MNEMONIC } from '@aztec/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { type L1TxUtilsConfig, createL1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { retryUntil } from '@aztec/foundation/retry';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxideTippedWithdrawalProcessor, OxideTippedWithdrawalProcessorConfig } from '@oxide/atlatl-oxide/index.js';
import { deployOperationExecutor } from '@oxide/l1-contracts';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js/chainlink_price_oracle.js';
import { InMemoryWithdrawalJobStore } from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import { jest } from '@jest/globals';
import type { Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

// Distinct mnemonic indices for the two competing processors (tip test), the single profit-test processor, and
// the floor-test processor, so their L1 reward addresses differ.
const PROCESSOR_ADDRESS_INDICES = [50, 51];
const PROFIT_PROCESSOR_ADDRESS_INDEX = 52;
const FLOOR_PROCESSOR_ADDRESS_INDEX = 53;

// Fixed-profit-subsidy test: the manager is loaded with the real gas model plus a gas-price ceiling and
// token/ETH rate, so it reimburses the settlement gas on top of a fixed per-op profit. FIXED_PROFIT_TOKEN is
// large relative to the gas cost so the model's small over-estimate stays well inside the 1% assertion.
const FIXED_PROFIT_TOKEN = 1_000n * 10n ** 18n;
const PROFIT_DEPOSIT_AMOUNT = 2_000n * 10n ** 18n;
const MAX_SUBSIDY_TOKEN = 2_000n * 10n ** 18n;
const SUBSIDY_BUDGET = 1_000_000n * 10n ** 18n;
const GAS_PRICE_CEILING_WEI = 1_000n * 10n ** 9n; // 1000 gwei — above any test tx gas price, so gas is fully priced
const TOKEN_WEI_PER_ETH = 3_000n * 10n ** 18n;

// A trivial oracle: gas is free, native value prices to zero, and token value maps 1:1 — so any positive
// processor tip makes the batch profitable and the publisher's executor floor is always zero. (The publisher
// derives its floor from getTokenAmountForNative and the job manager prices gas via getNativeTokenPrice, which
// is why both must be zero.) Keeps the tests focused on discovery → finalization rather than pricing.
const priceOracle = {
  getGasCost: () => Promise.resolve(0n),
  getNativeTokenPrice: () => Promise.resolve(0n),
  getTokenPrice: (_token: EthAddress, value: bigint) => Promise.resolve(value),
  getTokenAmountForNative: (_token: EthAddress, _nativeValue: bigint, _roundUp: boolean) => Promise.resolve(0n),
} as unknown as ChainlinkPriceOracle;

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
  let profitProcessorAddress: EthAddress;
  // The frozen-withdrawal test runs its own portal + processor, started only after the freeze.
  let frozenProcessor: OxideTippedWithdrawalProcessor | undefined;
  // OperationExecutor every processor submits its batches through; deployed once for all portals.
  let operationExecutor: EthAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  const createProcessor = async (
    portalUnderTest: Portal,
    l1Signer: ExtendedViemWalletClient,
    l1TxConfig?: Partial<L1TxUtilsConfig>,
    overrides: Partial<OxideTippedWithdrawalProcessorConfig> = {},
  ) =>
    await OxideTippedWithdrawalProcessor.create({
      node: aztecNode,
      poolAddress: portalUnderTest.pool.address,
      portalAddress: portalUnderTest.portal.address,
      subsidyManagerAddress: portalUnderTest.withdrawalSubsidyManagerAddress,
      operationExecutor,
      teeSigner: portalUnderTest.signer,
      l1TxUtils: createL1TxUtils(l1Signer, undefined, l1TxConfig),
      priceOracle,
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

    operationExecutor = await deployOperationExecutor(rollupSetup.context.deployL1ContractsValues.l1Client);

    // Tip test: an unconfigured withdrawal subsidy manager (quotes no subsidy), so a processor's reward is exactly
    // the tip.
    portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });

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
      processors.push(await createProcessor(portal, l1Signer));
    }
    await Promise.all(processors.map(p => p.start()));

    // Profit test: a withdrawal subsidy manager that reimburses gas on top of FIXED_PROFIT_TOKEN, on its own portal
    // with a single processor.
    profitPortal = await factory.deployPortal({
      mintAmount: PROFIT_DEPOSIT_AMOUNT,
      fixedProfitToken: FIXED_PROFIT_TOKEN,
      maxSubsidyToken: MAX_SUBSIDY_TOKEN,
      subsidyBudget: SUBSIDY_BUDGET,
      gasPriceCeilingWei: GAS_PRICE_CEILING_WEI,
      tokenWeiPerEth: TOKEN_WEI_PER_ETH,
    });
    const profitL1Signer = createExtendedL1Client(
      l1RpcUrls,
      mnemonicToAccount(MNEMONIC, { addressIndex: PROFIT_PROCESSOR_ADDRESS_INDEX }),
      foundry,
    );
    profitProcessorAddress = EthAddress.fromString(profitL1Signer.account.address);
    await rollupSetup.context.ethCheatCodes.setBalance(profitProcessorAddress, 10n ** 20n);
    // Local chain rises too high the priority fees, cap it.
    profitProcessor = await createProcessor(profitPortal, profitL1Signer, { maxGwei: 10 });
    await profitProcessor.start();

    logger.info('Alice deposits into both portals');
    for (const [p, amount] of [
      [portal, DEPOSIT_AMOUNT],
      [profitPortal, PROFIT_DEPOSIT_AMOUNT],
    ] as const) {
      const sharedSecretSalt = Fr.random();
      const { event } = await p.deposit(alice, amount, sharedSecretSalt);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await p.storeDeposit(alice, amount, sharedSecretSalt, messageLeafIndex);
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
      expect(recipientAfter0 - recipientBefore).toBe(withdrawnAmount0 - processorTip0 - proverTip0);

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
      expect(recipientAfter1 - recipientAfter0).toBe(withdrawnAmount1 - processorTip1 - proverTip1);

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
      expect(recipientAfter2 - recipientAfter1).toBe(withdrawnAmount2 - processorTip2 - proverTip2);

      // The remaining processor can continue to process withdrawals and claim the tip.
      const processorAfter2 = await Promise.all(processorAddresses.map(a => portal.getPublicTokenBalance(a)));
      const balanceIncrements2 = processorAfter2.map((balance, i) => balance - processorBefore[i]);
      expect(balanceIncrements2).toContain(processorTip0);
      expect(balanceIncrements2).toContain(processorTip1 + processorTip2);
    },
    TIMEOUT,
  );

  it(
    'nets the configured fixed profit within 1% after paying for the settlement tx',
    async () => {
      const l1Client = rollupSetup.context.deployL1ContractsValues.l1Client;
      const recipient = profitProcessorAddress.toString() as Hex;

      const tokenBefore = await profitPortal.getPublicTokenBalance(profitProcessorAddress);
      const ethBefore = await l1Client.getBalance({ address: recipient });

      const withdrawnAmount = FIXED_PROFIT_TOKEN + 400n;
      const processorTip = FIXED_PROFIT_TOKEN;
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

      const tokensReceived = (await profitPortal.getPublicTokenBalance(profitProcessorAddress)) - tokenBefore;
      // The executor forwarded the whole payout (tip + subsidy) to the processor EOA and kept nothing.
      expect(await profitPortal.getPublicTokenBalance(operationExecutor)).toBe(0n);
      // Everything the processor's reward address spent on L1 in the window is the settlement tx's gas (its only
      // L1 tx), priced into tokens at the manager's token/ETH rate — the same rate the subsidy reimburses at.
      const ethPaid = ethBefore - (await l1Client.getBalance({ address: recipient }));
      const txPriceInTokens = (ethPaid * TOKEN_WEI_PER_ETH) / 10n ** 18n;
      const profit = tokensReceived - txPriceInTokens;

      const overagePct = (Number(profit - FIXED_PROFIT_TOKEN) / Number(FIXED_PROFIT_TOKEN)) * 100;
      logger.info(
        `[profit] received=${tokensReceived} txPrice=${txPriceInTokens} profit=${profit} ` +
          `target=${FIXED_PROFIT_TOKEN} (profit/target-1=${overagePct.toFixed(3)}%)`,
      );

      // The subsidy reimbursed the gas on top of the fixed profit, so the processor received strictly more than
      // the bare fixed profit.
      expect(tokensReceived).toBeGreaterThan(FIXED_PROFIT_TOKEN);
      // After paying for the settlement tx, the real profit lands within 1% of the configured fixed profit.
      const diff = profit > FIXED_PROFIT_TOKEN ? profit - FIXED_PROFIT_TOKEN : FIXED_PROFIT_TOKEN - profit;
      expect(diff * 100n).toBeLessThanOrEqual(FIXED_PROFIT_TOKEN);
    },
    TIMEOUT,
  );

  it(
    'defers a batch whose quoted payout is below the executor floor, submitting nothing',
    async () => {
      // Own portal + processor with an oracle that prices wei 1:1 into the quote currency: the publisher's
      // break-even floor (hundreds of thousands of gas at wei prices) then dwarfs the tiny tip, while gas stays
      // free for the selection side so the batch is still handed to the publisher.
      const floorOracle = {
        getGasCost: () => Promise.resolve(0n),
        getNativeTokenPrice: (value: bigint) => Promise.resolve(value),
        getTokenPrice: (_token: EthAddress, value: bigint) => Promise.resolve(value),
        getTokenAmountForNative: (_token: EthAddress, nativeValue: bigint, _roundUp: boolean) =>
          Promise.resolve(nativeValue),
      } as unknown as ChainlinkPriceOracle;
      const floorPortal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      const floorSigner = createExtendedL1Client(
        l1RpcUrls,
        mnemonicToAccount(MNEMONIC, { addressIndex: FLOOR_PROCESSOR_ADDRESS_INDEX }),
        foundry,
      );
      const floorProcessorAddress = EthAddress.fromString(floorSigner.account.address);
      await rollupSetup.context.ethCheatCodes.setBalance(floorProcessorAddress, 10n ** 20n);
      const floorStore = new InMemoryWithdrawalJobStore();
      const floorProcessor = await createProcessor(floorPortal, floorSigner, undefined, {
        priceOracle: floorOracle,
        createStore: () => floorStore,
      });
      await floorProcessor.start();

      try {
        const sharedSecretSalt = Fr.random();
        const { event } = await floorPortal.deposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);
        await floorPortal.storeDeposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt, messageLeafIndex);

        logger.info('Alice initiates a floor-test withdraw whose tip cannot cover the executor floor');
        const init = await floorPortal.withdraw(alice, BOB_L1_RECIPIENT, 400n, 70n, 20n);
        await rollupSetup.waitForReceiptProven(init.receipt);

        logger.info('Polling until the executor floor sends the batch back to proven');
        // A staged candidate that reappears as proven was declined by the publisher's floor check: a submitted job
        // would have been deleted (consumed) or marked retrying instead.
        let sawCandidate = false;
        await retryUntil(
          async () => {
            const jobs = await floorStore.getJobs();
            sawCandidate ||= jobs.some(job => job.status === 'candidate');
            return sawCandidate && jobs.some(job => job.status === 'proven');
          },
          'batch declined by executor floor',
          120,
          1,
        );

        // A floor miss is a price event, not a submission failure: the retry budget is untouched.
        const [deferred] = await floorStore.getJobs();
        expect(deferred.retries).toBe(0);
        // Nothing was submitted: the recipient is unpaid and no payout moved to the processor or the executor.
        expect(await floorPortal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
        expect(await floorPortal.getPublicTokenBalance(floorProcessorAddress)).toBe(0n);
        expect(await floorPortal.getPublicTokenBalance(operationExecutor)).toBe(0n);
      } finally {
        await floorProcessor.stop();
      }
    },
    TIMEOUT,
  );
});
