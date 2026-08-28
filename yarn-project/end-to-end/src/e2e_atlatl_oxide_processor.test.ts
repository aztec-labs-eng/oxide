import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { MNEMONIC } from '@aztec/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { retryUntil } from '@aztec/foundation/retry';
import { sleep } from '@aztec/foundation/sleep';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxideWithdrawalProcessor, OxideWithdrawalProcessorConfig } from '@oxide/atlatl-oxide/index.js';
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

// The tip-test portal runs with a nonzero FPC funding cut so relayer reward accounting includes the cut.
// exercised against the portal's skimmed payout.
const FPC_FUNDING_CUT = 25n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

// Distinct mnemonic indices give each relayer a separate L1 reward address.
const RELAYER_ADDRESS_INDICES = [50, 51];
const PROFIT_RELAYER_ADDRESS_INDEX = 52;
const MIN_PAYOUT_RELAYER_ADDRESS_INDEX = 53;

// The tip is large relative to the gas cost. The relayer accepts this user-funded exit without a subsidy.
const RELAYER_TIP_TOKEN = 1_000n * 10n ** 18n;
const PROFIT_DEPOSIT_AMOUNT = 2_000n * 10n ** 18n;
// shortfall would swamp the <1% modeling slack the profit test measures. Pin the bid to the reimbursed band, where a
// relayer that wants its gas paid runs anyway.
const PROFIT_TX_UTILS_CONFIG = {
  maxGwei: 0.1,
};

const MIN_PAYOUT_TX_UTILS_CONFIG = {
  minimumPriorityFeePerGas: 30,
};
const MIN_PAYOUT_RELAYER_TIP = 15n * 10n ** 17n;
const MIN_PAYOUT_DEPOSIT_AMOUNT = 2_000n * 10n ** 18n;
const MIN_PAYOUT_WITHDRAW_AMOUNT = 1_500n * 10n ** 18n;
// Several job-submitter poll intervals: long enough that the job was priced and declined, not merely not-yet-seen.
const DECLINE_OBSERVATION_MS = 10_000;

describe('e2e_atlatl_oxide_processor', () => {
  let rollupSetup: RollupSetup;
  let aztecNode: AztecNode;
  let l1RpcUrls: string[];

  let factory: PortalFactory;
  let alice: AztecAddress;
  let portal: Portal;
  let initiation: Awaited<ReturnType<Portal['withdraw']>>;
  const processors: OxideWithdrawalProcessor[] = [];
  const relayerAddresses: EthAddress[] = [];
  // The fixed-profit-subsidy test runs its own portal (manager configured to reimburse gas + pay a fixed
  // profit) and a single relayer, sharing the same rollup as the tip test.
  let profitPortal: Portal;
  let profitRelayer: OxideWithdrawalProcessor;
  let profitL1TxUtils: RelayerL1TxUtils;
  let profitRelayerAddress: EthAddress;
  // The frozen-withdrawal test runs its own portal + relayer, started only after the freeze.
  let frozenRelayer: OxideWithdrawalProcessor | undefined;
  // OperationExecutor protects shared L1 operations. It is deployed once for all portals.
  let operationExecutor: EthAddress;
  let priceOracle: ChainlinkPriceOracle;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  const createRelayer = (
    portalUnderTest: Portal,
    l1TxUtils: RelayerL1TxUtils,
    overrides: Partial<OxideWithdrawalProcessorConfig> = {},
  ): Promise<OxideWithdrawalProcessor> =>
    OxideWithdrawalProcessor.create({
      node: aztecNode,
      portalAddress: portalUnderTest.portal.address,
      operationExecutor,
      plainWithdrawalExecutor: portalUnderTest.plainWithdrawalExecutorAddress,
      resolveWithdrawalPayload: (contentHash, userPayloadHash) =>
        portalUnderTest.resolveWithdrawalPayload(contentHash, userPayloadHash),
      teeSigner: portalUnderTest.signer,
      l1TxUtils,
      priceOracle,
      allowUnprofitable: false,
      // Poll quickly so the test finalizes without waiting on the production cadence.
      txSourceOptions: { pollingIntervalMS: 500 },
      jobSubmitterOptions: { intervalMs: 500 },
      onError: error => logger.error(`Relayer error: ${error}`),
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

    // The relayer receives only the user-funded tip.
    portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT, fpcFundingCut: FPC_FUNDING_CUT });

    // Two independent relayers, each with its own funded L1 reward address.
    const l1Signers = RELAYER_ADDRESS_INDICES.map(addressIndex =>
      createExtendedL1Client(l1RpcUrls, mnemonicToAccount(MNEMONIC, { addressIndex }), foundry),
    );
    for (const l1Signer of l1Signers) {
      const address = EthAddress.fromString(l1Signer.account.address);
      relayerAddresses.push(address);
      await rollupSetup.context.ethCheatCodes.setBalance(address, 10n ** 20n);
    }

    logger.info('Starting two competing OxideWithdrawalProcessors');
    for (const l1Signer of l1Signers) {
      // Which of the two relayers captures the tip is what this portal's test is about, not whether the tip
      // covers gas — these tips are a few base units against a real settlement cost. `allowUnprofitable` is the
      // production flag that says exactly that: it zeroes the selection price and the publisher's minPayout.
      processors.push(await createRelayer(portal, createRelayerL1TxUtils(l1Signer), { allowUnprofitable: true }));
    }
    await Promise.all(processors.map(p => p.start()));

    // Profit test: a portal with one relayer and a user-funded tip.
    profitPortal = await factory.deployPortal({
      mintAmount: PROFIT_DEPOSIT_AMOUNT,
    });
    const profitL1Signer = createExtendedL1Client(
      l1RpcUrls,
      mnemonicToAccount(MNEMONIC, { addressIndex: PROFIT_RELAYER_ADDRESS_INDEX }),
      foundry,
    );
    profitRelayerAddress = EthAddress.fromString(profitL1Signer.account.address);
    await rollupSetup.context.ethCheatCodes.setBalance(profitRelayerAddress, 10n ** 20n);
    profitL1TxUtils = createRelayerL1TxUtils(profitL1Signer, PROFIT_TX_UTILS_CONFIG);
    profitRelayer = await createRelayer(profitPortal, profitL1TxUtils);
    await profitRelayer.start();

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
      [...processors, profitRelayer, frozenRelayer]
        .filter((p): p is OxideWithdrawalProcessor => p !== undefined)
        .map(p => p.stop()),
    );
    await rollupSetup.teardown();
  });

  it(
    'finalizes the withdrawal and pays the relayer tip to one of two competing relayers',
    async () => {
      const recipientBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      const relayerBefore = await Promise.all(relayerAddresses.map(a => portal.getPublicTokenBalance(a)));

      // First withdrawal

      const withdrawnAmount0 = 400n;
      const relayerTip0 = 70n;
      const proverTip0 = 20n;

      logger.info(`Alice initiates a withdraw with relayerTip=${relayerTip0}, proverTip=${proverTip0}`);
      initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, withdrawnAmount0, relayerTip0, proverTip0);
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      logger.info('Polling until the recipient is paid through the Portal');
      await retryUntil(
        async () => (await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) > recipientBefore,
        'withdrawal finalized',
        120,
        1,
      );

      const recipientAfter0 = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      expect(recipientAfter0 - recipientBefore).toBe(withdrawnAmount0 - relayerTip0 - proverTip0 - FPC_FUNDING_CUT);

      // Exactly one relayer settled the exit and collected the relayer tip.
      const relayerAfter0 = await Promise.all(relayerAddresses.map(a => portal.getPublicTokenBalance(a)));
      const balanceIncrements0 = relayerAfter0.map((balance, i) => balance - relayerBefore[i]);
      expect(balanceIncrements0).toContain(relayerTip0);
      expect(balanceIncrements0).toContain(0n);

      // The plain executor forwards the tip to the relayer EOA and retains no funds.
      expect(await portal.getPublicTokenBalance(operationExecutor)).toBe(0n);

      // Stop the relayer that claimed the tip. The other relayer claims the next tip.
      const relayerWithTip = balanceIncrements0[0] ? processors[0] : processors[1];
      await relayerWithTip.stop();

      // Second withdrawal

      const withdrawnAmount1 = 300n;
      const relayerTip1 = 50n;
      const proverTip1 = 60n;

      logger.info(`Alice initiates a withdraw with relayerTip=${relayerTip1}, proverTip=${proverTip1}`);
      initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, withdrawnAmount1, relayerTip1, proverTip1);
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      logger.info('Polling until the recipient is paid through the Portal');
      await retryUntil(
        async () => (await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) > recipientAfter0,
        'withdrawal finalized',
        120,
        1,
      );

      const recipientAfter1 = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      expect(recipientAfter1 - recipientAfter0).toBe(withdrawnAmount1 - relayerTip1 - proverTip1 - FPC_FUNDING_CUT);

      // Each relayer collected exactly one tip.
      const relayerAfter1 = await Promise.all(relayerAddresses.map(a => portal.getPublicTokenBalance(a)));
      const balanceIncrements1 = relayerAfter1.map((balance, i) => balance - relayerBefore[i]);
      expect(balanceIncrements1).toContain(relayerTip0);
      expect(balanceIncrements1).toContain(relayerTip1);

      // Third withdrawal

      const withdrawnAmount2 = 100n;
      const relayerTip2 = 9n;
      const proverTip2 = 8n;

      logger.info(`Alice initiates a withdraw with relayerTip=${relayerTip2}, proverTip=${proverTip2}`);
      initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, withdrawnAmount2, relayerTip2, proverTip2);
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      logger.info('Polling until the recipient is paid through the Portal');
      await retryUntil(
        async () => (await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) > recipientAfter1,
        'withdrawal finalized',
        120,
        1,
      );

      const recipientAfter2 = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      expect(recipientAfter2 - recipientAfter1).toBe(withdrawnAmount2 - relayerTip2 - proverTip2 - FPC_FUNDING_CUT);

      // The remaining relayer can continue to process withdrawals and claim the tip.
      const relayerAfter2 = await Promise.all(relayerAddresses.map(a => portal.getPublicTokenBalance(a)));
      const balanceIncrements2 = relayerAfter2.map((balance, i) => balance - relayerBefore[i]);
      expect(balanceIncrements2).toContain(relayerTip0);
      expect(balanceIncrements2).toContain(relayerTip1 + relayerTip2);

      // The FPC funder accrued one cut for the deposit and one per finalized withdrawal.
      expect(await portal.getPublicTokenBalance(portal.fpcFunderAddress)).toBe(4n * FPC_FUNDING_CUT);
    },
    TIMEOUT,
  );

  it(
    'pays the relayer its user-funded tip',
    async () => {
      const sendSpy = jest.spyOn(profitL1TxUtils, 'sendTransactionWithGasPrice');

      const tokenBefore = await profitPortal.getPublicTokenBalance(profitRelayerAddress);

      const withdrawnAmount = RELAYER_TIP_TOKEN + 400n;
      const relayerTip = RELAYER_TIP_TOKEN;
      const proverTip = 5n;
      logger.info(`Alice initiates a profit-test withdraw with relayerTip=${relayerTip}, proverTip=${proverTip}`);
      const init = await profitPortal.withdraw(alice, BOB_L1_RECIPIENT, withdrawnAmount, relayerTip, proverTip);
      await rollupSetup.waitForReceiptProven(init.receipt);

      logger.info('Polling until the profit-test relayer is paid');
      await retryUntil(
        async () => (await profitPortal.getPublicTokenBalance(profitRelayerAddress)) > tokenBefore,
        'relayer paid',
        120,
        1,
      );

      expect(sendSpy).toHaveBeenCalledTimes(1);

      const tokensReceived = (await profitPortal.getPublicTokenBalance(profitRelayerAddress)) - tokenBefore;
      // The executor forwarded the user-funded tip to the relayer EOA and kept nothing.
      expect(await profitPortal.getPublicTokenBalance(operationExecutor)).toBe(0n);
      expect(tokensReceived).toBe(RELAYER_TIP_TOKEN);
    },
    TIMEOUT,
  );

  it(
    'defers an exit whose payout is below the executor minPayout, submitting nothing',
    async () => {
      // This relayer uses the suite's real oracle. The relayer floors
      // its priority fee far above the chain's, so its break-even payout - what the publisher passes as the
      // executor's on-chain minPayout - sits above anything this tip can pay.
      const minPayoutPortal = await factory.deployPortal({ mintAmount: MIN_PAYOUT_DEPOSIT_AMOUNT });
      const minPayoutSigner = createExtendedL1Client(
        l1RpcUrls,
        mnemonicToAccount(MNEMONIC, { addressIndex: MIN_PAYOUT_RELAYER_ADDRESS_INDEX }),
        foundry,
      );
      const minPayoutRelayerAddress = EthAddress.fromString(minPayoutSigner.account.address);
      await rollupSetup.context.ethCheatCodes.setBalance(minPayoutRelayerAddress, 10n ** 20n);
      const minPayoutStore = new InMemoryWithdrawalJobStore();
      const minPayoutTxUtils = createRelayerL1TxUtils(minPayoutSigner, MIN_PAYOUT_TX_UTILS_CONFIG);
      const minPayoutRelayer = await createRelayer(minPayoutPortal, minPayoutTxUtils, {
        createStore: () => minPayoutStore,
      });
      await minPayoutRelayer.start();

      try {
        const sharedSecretSalt = Fr.random();
        const { event } = await minPayoutPortal.deposit(alice, MIN_PAYOUT_DEPOSIT_AMOUNT, sharedSecretSalt);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);
        await minPayoutPortal.storeDeposit(alice, MIN_PAYOUT_DEPOSIT_AMOUNT, sharedSecretSalt, messageLeafIndex);

        const { maxFeePerGas } = await minPayoutTxUtils.getGasPrice();
        logger.info(
          `[minPayout] tip=${MIN_PAYOUT_RELAYER_TIP} ` +
            `minPayout~${await priceOracle.weiToUSD(300_000n * maxFeePerGas)}`,
        );

        logger.info('Alice initiates a minPayout-test withdraw whose tip cannot cover the executor minPayout');
        const init = await minPayoutPortal.withdraw(
          alice,
          BOB_L1_RECIPIENT,
          MIN_PAYOUT_WITHDRAW_AMOUNT,
          MIN_PAYOUT_RELAYER_TIP,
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

        // Give the relayer several poll intervals to price the job and decline it. Both stages price at the same
        // max fee, so the decline lands wherever the shortfall is seen first; either way the job never leaves
        // `proven`. A submitted one would be deleted (consumed) or marked retrying.
        logger.info('Holding to confirm the job is priced and declined rather than submitted');
        await sleep(DECLINE_OBSERVATION_MS);

        // A payout miss is a price event, not a submission failure: the status and retry budget are untouched.
        const [declined] = await minPayoutStore.getJobs();
        expect(declined.status).toBe('proven');
        expect(declined.retries).toBe(0);
        // Nothing was submitted: the recipient is unpaid and no payout moved to the relayer or the executor.
        expect(await minPayoutPortal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
        expect(await minPayoutPortal.getPublicTokenBalance(minPayoutRelayerAddress)).toBe(0n);
        expect(await minPayoutPortal.getPublicTokenBalance(operationExecutor)).toBe(0n);
      } finally {
        await minPayoutRelayer.stop();
      }
    },
    TIMEOUT,
  );
});
