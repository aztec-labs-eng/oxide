import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { MNEMONIC } from '@aztec/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { retryUntil } from '@aztec/foundation/retry';
import { sleep } from '@aztec/foundation/sleep';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxideTippedWithdrawalProcessor, OxideTippedWithdrawalProcessorConfig } from '@oxide/atlatl-oxide/index.js';
import { deployOperationExecutor } from '@oxide/l1-contracts';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js/chainlink_price_oracle.js';
import { type RelayerL1TxUtils, createRelayerL1TxUtils } from '@atlatl/atlatl-js/relayer_l1_tx_utils.js';
import { InMemoryWithdrawalJobStore } from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import { jest } from '@jest/globals';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;

const FPC_FUNDING_CUT = 25n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

// Distinct mnemonic indices for the two competing processors (tip test) and the minPayout-test processor, so
// their L1 reward addresses differ.
const PROCESSOR_ADDRESS_INDICES = [50, 51];
const MIN_PAYOUT_PROCESSOR_ADDRESS_INDEX = 53;

const MIN_PAYOUT_TX_UTILS_CONFIG = {
  minimumPriorityFeePerGas: 30,
};
const MIN_PAYOUT_PROCESSOR_TIP = 15n * 10n ** 17n;
const MIN_PAYOUT_DEPOSIT_AMOUNT = 2_000n * 10n ** 18n;
const MIN_PAYOUT_WITHDRAW_AMOUNT = 1_500n * 10n ** 18n;
// Several batch-submitter poll intervals: long enough that the job was priced and declined, not merely not-yet-seen.
const DECLINE_OBSERVATION_MS = 10_000;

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
  // The frozen-withdrawal test runs its own portal + processor, started only after the freeze.
  let frozenProcessor: OxideTippedWithdrawalProcessor | undefined;
  // OperationExecutor every processor submits its batches through; deployed once for all portals.
  let operationExecutor: EthAddress;
  let priceOracle: ChainlinkPriceOracle;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  const createProcessor = (
    portalUnderTest: Portal,
    l1TxUtils: RelayerL1TxUtils,
    overrides: Partial<OxideTippedWithdrawalProcessorConfig> = {},
  ): Promise<OxideTippedWithdrawalProcessor> =>
    OxideTippedWithdrawalProcessor.create({
      node: aztecNode,
      portalAddress: portalUnderTest.portal.address,
      plainWithdrawalExecutor: portalUnderTest.plainWithdrawalExecutorAddress,
      operationExecutor,
      plainWithdrawalExecutor: portalUnderTest.plainWithdrawalExecutorAddress,
      withdrawalSubsidyManager: portalUnderTest.withdrawalSubsidyManagerAddress,
      teeSigner: portalUnderTest.signer,
      l1TxUtils,
      priceOracle,
      allowUnprofitable: false,
      // Poll quickly so the test finalizes without waiting on the production cadence.
      txSourceOptions: { pollingIntervalMS: 500 },
      jobSubmitterOptions: { intervalMs: 500 },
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
      processors.push(await createProcessor(portal, createRelayerL1TxUtils(l1Signer), { allowUnprofitable: true }));
    }
    await Promise.all(processors.map(p => p.start()));

    logger.info('Alice deposits into the portal');
    const sharedSecretSalt = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt);
    // The event amount is the L2-credited amount: the sent amount minus the portal's FPC funding cut.
    const { leafIndex: messageLeafIndex, messageKey, amount: creditedAmount } = event!;
    await rollupSetup.makeInboxMessageConsumable(messageKey);
    await portal.storeDeposit(alice, creditedAmount, sharedSecretSalt, messageLeafIndex);
  }, TIMEOUT);

  afterAll(async () => {
    await Promise.all(
      [...processors, frozenProcessor]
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

      logger.info('Polling until the recipient is paid (withdrawal finalized through the Portal)');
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

      logger.info('Polling until the recipient is paid (withdrawal finalized through the Portal)');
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

      logger.info('Polling until the recipient is paid (withdrawal finalized through the Portal)');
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
    'defers a batch whose payout is below the executor minPayout, submitting nothing',
    async () => {
      // Own portal + processor, withdrawals and prover claims priced by the suite's real oracle. The processor floors
      // its priority fee far above the chain's, so its break-even payout - what the publisher passes as the
      // executor's on-chain minPayout - sits above anything this tip can pay.
      const minPayoutPortal = await factory.deployPortal({ mintAmount: MIN_PAYOUT_DEPOSIT_AMOUNT });
      const minPayoutSigner = createExtendedL1Client(
        l1RpcUrls,
        mnemonicToAccount(MNEMONIC, { addressIndex: MIN_PAYOUT_PROCESSOR_ADDRESS_INDEX }),
        foundry,
      );
      const minPayoutProcessorAddress = EthAddress.fromString(minPayoutSigner.account.address);
      await rollupSetup.context.ethCheatCodes.setBalance(minPayoutProcessorAddress, 10n ** 20n);
      const minPayoutStore = new InMemoryWithdrawalJobStore();
      const minPayoutTxUtils = createRelayerL1TxUtils(minPayoutSigner, MIN_PAYOUT_TX_UTILS_CONFIG);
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

        const { maxFeePerGas } = await minPayoutTxUtils.getGasPrice();
        logger.info(
          `[minPayout] tip=${MIN_PAYOUT_PROCESSOR_TIP} ` +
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

        logger.info('Polling until the withdrawal is proven and priceable');
        await retryUntil(
          async () => (await minPayoutStore.getJobs())[0]?.status === 'proven',
          'withdrawal job proven',
          120,
          1,
        );

        // Give the processor several poll intervals to price the job and decline it. Both stages price at the same
        // max fee, so the decline lands wherever the shortfall is seen first; either way the job never leaves
        // `proven`. A submitted one would be deleted (consumed) or marked retrying.
        logger.info('Holding to confirm the job is priced and declined rather than submitted');
        await sleep(DECLINE_OBSERVATION_MS);

        // A payout miss is a price event, not a submission failure: the status and retry budget are untouched.
        const [declined] = await minPayoutStore.getJobs();
        expect(declined.status).toBe('proven');
        expect(declined.retries).toBe(0);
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
