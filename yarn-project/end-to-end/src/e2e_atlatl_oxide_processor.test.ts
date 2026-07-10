import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { MNEMONIC } from '@aztec/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { createL1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { retryUntil } from '@aztec/foundation/retry';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxideTippedWithdrawalProcessor } from '@oxide/atlatl-oxide/index.js';

import { PriceOracle } from '@atlatl/atlatl-js/withdrawal_processor/index.js';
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

// Distinct mnemonic indices for the two competing processors (tip test) and the single profit-test processor,
// so their L1 reward addresses differ.
const PROCESSOR_ADDRESS_INDICES = [50, 51];
const PROFIT_PROCESSOR_ADDRESS_INDEX = 52;
const FROZEN_PROCESSOR_ADDRESS_INDEX = 53;

// Fixed-profit-subsidy test: the manager is loaded with the real gas model plus a gas-price ceiling and
// token/ETH rate, so it reimburses the settlement gas on top of a fixed per-op profit. FIXED_PROFIT_TOKEN is
// large relative to the gas cost so the model's small over-estimate stays well inside the 1% assertion.
const FIXED_PROFIT_TOKEN = 1_000n * 10n ** 18n;
const MAX_SUBSIDY_TOKEN = 2_000n * 10n ** 18n;
const SUBSIDY_BUDGET = 1_000_000n * 10n ** 18n;
const GAS_PRICE_CEILING_WEI = 1_000n * 10n ** 9n; // 1000 gwei — above any test tx gas price, so gas is fully priced
const TOKEN_WEI_PER_ETH = 3_000n * 10n ** 18n;

// A trivial linear oracle: gas is free and token value maps 1:1, so any positive processor tip makes
// the batch profitable. Keeps the test focused on discovery → finalization rather than pricing.
const priceOracle: PriceOracle = {
  getGasCost: () => Promise.resolve(0n),
  getBaseFee: () => Promise.resolve(0n),
  getNativeTokenPrice: value => Promise.resolve(value),
  getTokenPrice: (_token, value) => Promise.resolve(value),
};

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
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  const createProcessor = async (portalUnderTest: Portal, l1Signer: ExtendedViemWalletClient) =>
    await OxideTippedWithdrawalProcessor.create({
      node: aztecNode,
      poolAddress: portalUnderTest.pool.address,
      portalAddress: portalUnderTest.portal.address,
      subsidyManagerAddress: portalUnderTest.subsidyManagerAddress,
      teeSigner: portalUnderTest.signer,
      l1TxUtils: createL1TxUtils(l1Signer),
      priceOracle,
      // Poll quickly so the test finalizes without waiting on the production cadence.
      txSourceOptions: { pollingIntervalMS: 500 },
      profitManagerOptions: { intervalMs: 500 },
      onError: error => logger.error(`Processor error: ${error}`),
    });

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    ({
      aztecNode,
      config: { l1RpcUrls },
    } = rollupSetup.context);

    factory = new PortalFactory(rollupSetup);
    [alice] = rollupSetup.context.accounts;

    // Tip test: an unconfigured fixed-profit manager (quotes no subsidy), so a processor's reward is exactly
    // the tip.
    portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT, subsidyManager: 'fixedProfit' });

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

    // Profit test: a fixed-profit manager that reimburses gas on top of FIXED_PROFIT_TOKEN, on its own portal
    // with a single processor.
    profitPortal = await factory.deployPortal({
      mintAmount: DEPOSIT_AMOUNT,
      subsidyManager: 'fixedProfit',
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
    profitProcessor = await createProcessor(profitPortal, profitL1Signer);
    await profitProcessor.start();

    logger.info('Alice deposits into both portals');
    for (const p of [portal, profitPortal]) {
      const messageSecret = Fr.random();
      const { event } = await p.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await p.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);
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
      await rollupSetup.ensureArchiveRootForReceipt(initiation.receipt);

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
      await rollupSetup.ensureArchiveRootForReceipt(initiation.receipt);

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
      await rollupSetup.ensureArchiveRootForReceipt(initiation.receipt);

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

      const withdrawnAmount = 400n;
      const processorTip = 10n;
      const proverTip = 5n;
      logger.info(`Alice initiates a profit-test withdraw with processorTip=${processorTip}, proverTip=${proverTip}`);
      const init = await profitPortal.withdraw(alice, BOB_L1_RECIPIENT, withdrawnAmount, processorTip, proverTip);
      await rollupSetup.waitForReceiptProven(init.receipt);
      await rollupSetup.ensureArchiveRootForReceipt(init.receipt);

      logger.info('Polling until the profit-test processor is paid');
      await retryUntil(
        async () => (await profitPortal.getPublicTokenBalance(profitProcessorAddress)) > tokenBefore,
        'processor paid',
        120,
        1,
      );

      const tokensReceived = (await profitPortal.getPublicTokenBalance(profitProcessorAddress)) - tokenBefore;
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
    'flips a running processor to the refund path when the portal freezes mid-flight',
    async () => {
      const withdrawnAmount = DEPOSIT_AMOUNT;
      const processorTip = 25n;
      const proverTip = 15n;
      const netAmount = withdrawnAmount - processorTip - proverTip;

      // Own portal so the one-shot freeze does not disturb the other tests.
      const frozenPortal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT, subsidyManager: 'fixedProfit' });

      logger.info('Alice deposits into the freeze-test portal');
      const messageSecret = Fr.random();
      const { event } = await frozenPortal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await frozenPortal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);

      // Start the withdrawal at a fresh epoch boundary so the burn and the freeze land in the same epoch -
      // the refund path requires burnEpoch == freezeEpoch.
      await rollupSetup.context.cheatCodes.rollup.advanceToNextEpoch();
      // Mark prior blocks proven so advancing the epoch does not leave the deposit epoch pending and prunable.
      await rollupSetup.context.cheatCodes.rollup.markAsProven();

      const l1Signer = createExtendedL1Client(
        l1RpcUrls,
        mnemonicToAccount(MNEMONIC, { addressIndex: FROZEN_PROCESSOR_ADDRESS_INDEX }),
        foundry,
      );
      const processorAddress = EthAddress.fromString(l1Signer.account.address);
      await rollupSetup.context.ethCheatCodes.setBalance(processorAddress, 10n ** 20n);
      const recipientBefore = await frozenPortal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      const processorBefore = await frozenPortal.getPublicTokenBalance(processorAddress);

      // Start the processor while the portal is still live; it discovers the withdrawal as an ordinary one.
      logger.info('Starting a processor against the live portal');
      frozenProcessor = await createProcessor(frozenPortal, l1Signer);
      await frozenProcessor.start();

      logger.info(`Alice initiates a withdraw with processorTip=${processorTip}, proverTip=${proverTip}`);
      const init = await frozenPortal.withdraw(alice, BOB_L1_RECIPIENT, withdrawnAmount, processorTip, proverTip);
      // Prove the burn so its checkpoint lands inside the frozen snapshot. Proving produces no L2 block, so the
      // archive tip stays at the burn block and the running processor's ordinary-path build keeps returning
      // 'retry' — it cannot finalize before the next block lands.
      const burnReceipt = await aztecNode.getTxReceipt(init.receipt.txHash);
      const burnEpoch = burnReceipt.epochNumber!;
      await rollupSetup.waitForReceiptProven(init.receipt);

      logger.info('Freezing the portal mid-flight — the discovered withdrawal must divert to refundWithdrawal');
      await frozenPortal.freeze();
      // Confirm the burn sits in the freeze epoch, so finalization must take the refund path (the
      // ordinary `withdraw` reverts for the freeze epoch on a frozen portal).
      const freezeEpoch = await frozenPortal.portal.getFreezeEpochNumber();
      expect(BigInt(burnEpoch)).toBe(BigInt(freezeEpoch));

      // Land the witness-reference successor block (freeze checkpoint end + 1) the refund proof needs.
      await frozenPortal.ensureFreezeArchiveResolvable();

      logger.info('Polling until the recipient is paid through the refund path');
      await retryUntil(
        async () => (await frozenPortal.getPublicTokenBalance(BOB_L1_RECIPIENT)) > recipientBefore,
        'frozen withdrawal finalized',
        120,
        1,
      );

      // Recipient got the amount minus both tips; the processor collected the processor tip; the portal
      // still escrows the prover tip for a later prover claim.
      expect((await frozenPortal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - recipientBefore).toBe(netAmount);
      expect((await frozenPortal.getPublicTokenBalance(processorAddress)) - processorBefore).toBe(processorTip);
      expect(await frozenPortal.getPortalBalance()).toBe(proverTip);
    },
    TIMEOUT,
  );
});
