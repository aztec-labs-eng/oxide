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
import { estimateWithdrawOperationGas, gasModel } from '@oxide/atlatl-oxide/withdrawal/gas_model.js';
import { PoolAbi } from '@oxide/l1-contracts';

import {
  POOL_GAS_MODEL__BASE_BATCH_GAS_ALLOWING_SKIP,
  POOL_GAS_MODEL__PER_WITHDRAWAL_GAS_ALLOWING_SKIP,
} from '@atlatl/atlatl-js/withdrawal_processor/config.js';
import { PriceOracle } from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import { jest } from '@jest/globals';
import { type Hex, decodeFunctionData, getAbiItem } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

// Distinct mnemonic indices for the two competing processors so their L1 reward addresses differ.
const PROCESSOR_ADDRESS_INDICES = [50, 51];

// A trivial linear oracle: gas is free and token value maps 1:1, so any positive processor tip makes
// the batch profitable. Keeps the test focused on discovery → finalization rather than pricing.
const priceOracle: PriceOracle = {
  getGasCost: () => Promise.resolve(0n),
  getNativeTokenPrice: value => Promise.resolve(value),
  getTokenPrice: (_token, value) => Promise.resolve(value),
};

const WITHDRAWALS_PROCESSED_EVENT = getAbiItem({ abi: PoolAbi, name: 'WithdrawalsProcessed' });

/** Re-derive the batch gas the same way the profit manager does (allow-skip path) */
function estimateBatchGas(withdrawals: readonly { processData: Hex }[]): bigint {
  let estimate = POOL_GAS_MODEL__BASE_BATCH_GAS_ALLOWING_SKIP;
  for (const w of withdrawals) {
    estimate +=
      POOL_GAS_MODEL__PER_WITHDRAWAL_GAS_ALLOWING_SKIP +
      gasModel.subsidyGas +
      estimateWithdrawOperationGas(w.processData);
  }
  estimate += gasModel.releaseFundsGas;
  estimate += gasModel.subsideReleaseFundsGas;
  return estimate;
}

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
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  /** Fetch the most recent Pool batch tx (since `fromBlock`), and compare its actual L1 `gasUsed`
   *  against the gas model's estimate built from the exact submitted `processData`. */
  const checkBatchGas = async (label: string, fromBlock: bigint) => {
    const l1Client = rollupSetup.context.deployL1ContractsValues.l1Client;
    const logs = await l1Client.getLogs({
      address: portal.pool.address.toString() as Hex,
      event: WITHDRAWALS_PROCESSED_EVENT,
      fromBlock,
    });
    // Find the winning tx - the one that actually settled.
    const settled = logs.filter(l => (l.args as { successCount?: bigint }).successCount! > 0n);
    expect(settled.length).toBeGreaterThan(0);
    const txHash = settled[settled.length - 1].transactionHash!;
    const [receipt, tx] = await Promise.all([
      l1Client.getTransactionReceipt({ hash: txHash }),
      l1Client.getTransaction({ hash: txHash }),
    ]);
    const { args } = decodeFunctionData({ abi: PoolAbi, data: tx.input });
    const withdrawals = args[2] as readonly { processData: Hex }[];

    const actual = receipt.gasUsed;
    const estimate = estimateBatchGas(withdrawals);
    const ratio = Number(actual) / Number(estimate);
    logger.info(
      `[gas] ${label}: ${withdrawals.length} withdrawal(s) — actual=${actual} estimated=${estimate} ` +
        `(actual/estimate=${ratio.toFixed(3)})`,
    );
    // Sanity bound only (2x): a real batch is its own L1 tx, so it pays cold contract-account
    // accesses (Pool/Portal/Outbox/token/SubsidyManager) and a cold processor-balance write that the
    // warm-steady-state model omits — so actual runs above estimate, especially on first payout.
    expect(actual).toBeLessThan(estimate * 2n);
    expect(actual).toBeGreaterThan(estimate / 2n);
  };

  const createProcessor = async (l1Signer: ExtendedViemWalletClient) =>
    await OxideTippedWithdrawalProcessor.create({
      node: aztecNode,
      poolAddress: portal.pool.address,
      portalAddress: portal.portal.address,
      subsidyManagerAddress: portal.subsidyManagerAddress,
      teeSigner: portal.signer,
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
      processors.push(await createProcessor(l1Signer));
    }
    await Promise.all(processors.map(p => p.start()));

    logger.info('Alice deposits');
    const messageSecret = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
    const { leafIndex: messageLeafIndex, messageKey } = event!;
    await rollupSetup.makeInboxMessageConsumable(messageKey);
    await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);
  }, TIMEOUT);

  afterAll(async () => {
    await Promise.all(processors.map(p => p.stop()));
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

      const l1Block0 = await rollupSetup.context.deployL1ContractsValues.l1Client.getBlockNumber();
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

      await checkBatchGas('withdrawal 0', l1Block0);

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

      const l1Block1 = await rollupSetup.context.deployL1ContractsValues.l1Client.getBlockNumber();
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

      await checkBatchGas('withdrawal 1', l1Block1);

      // Each processor collected exactly one tip.
      const processorAfter1 = await Promise.all(processorAddresses.map(a => portal.getPublicTokenBalance(a)));
      const balanceIncrements1 = processorAfter1.map((balance, i) => balance - processorBefore[i]);
      expect(balanceIncrements1).toContain(processorTip0);
      expect(balanceIncrements1).toContain(processorTip1);

      // Third withdrawal

      const withdrawnAmount2 = 100n;
      const processorTip2 = 9n;
      const proverTip2 = 8n;

      const l1Block2 = await rollupSetup.context.deployL1ContractsValues.l1Client.getBlockNumber();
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

      await checkBatchGas('withdrawal 2', l1Block2);

      // The remaining processor can continue to process withdrawals and claim the tip.
      const processorAfter2 = await Promise.all(processorAddresses.map(a => portal.getPublicTokenBalance(a)));
      const balanceIncrements2 = processorAfter2.map((balance, i) => balance - processorBefore[i]);
      expect(balanceIncrements2).toContain(processorTip0);
      expect(balanceIncrements2).toContain(processorTip1 + processorTip2);
    },
    TIMEOUT,
  );
});
