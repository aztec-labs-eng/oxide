import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { retryUntil } from '@aztec/foundation/retry';
import { sleep } from '@aztec/foundation/sleep';

import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { privateKeyToAccount } from 'viem/accounts';

import { getL1PrivateKey, getL1RpcUrl } from './test_utils/l1/l1.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RelayerHarness } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 900_000;

// Under the protocol's per-tx amount cap (`OxideConstants.TX_AMOUNT_CAP`, 2583e18).
const DEPOSIT_AMOUNT = 2_000n * 10n ** 18n;
const WITHDRAW_AMOUNT = 500n * 10n ** 18n;
// Clears the proof-submission gas of the epoch prefix at the stubbed feed by about 10x, so proving it is profitable.
const PROVER_TIP = 15n * 10n ** 18n;
// A tenth of a cent: below the gas a claim adds to a batch, so the collector never submits it.
const TINY_PROVER_TIP = 10n ** 15n;
// The prover subsidy pays nothing per claim, so the relayer's reward is the prover tips alone.
const SUBSIDY_PRICING = {
  withdrawalSubsidyStartPriceWei: 1_000n * 10n ** 9n,
  maxSubsidyPerWithdrawal: 1_000n,
  subsidyPerProverClaim: 0n,
};
const SUBSIDY_BUDGET = 1_000_000n;
const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_EPOCH_PROOFS_RELAYER_PRIVATE_KEY';

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

/** The epoch-proofs mode run by the production relayer: the early proof starter and the prover-claim collector. */
describe('e2e_epoch_proofs_relayer', () => {
  const logger = getLogger();
  const relayerPrivateKey = getL1PrivateKey(9);
  const relayerAddress = EthAddress.fromString(privateKeyToAccount(relayerPrivateKey).address);

  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let relayer: RelayerHarness;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // The prover node proves under the relayer's address, so the Portal records the relayer as first prover and pays
    // it the tips its key claims. The prover node still publishes from its own key.
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 1, mode: 'prover', proverId: relayerAddress });
    [alice] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({
      mintAmount: DEPOSIT_AMOUNT,
      subsidyPricing: SUBSIDY_PRICING,
      subsidyBudget: SUBSIDY_BUDGET,
    });

    const sharedSecretSalt = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt);
    await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
    await portal.storeDeposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt, event!.leafIndex);

    const { l1Client, rollupVersion } = rollupSetup.context.deployL1ContractsValues;
    relayer = await RelayerHarness.start({
      rollupSetup,
      tempDirPrefix: 'oxide-epoch-proofs-e2e-',
      relayerPrivateKey,
      teeSigner: portal.signer,
      serveProverNode: true,
      deployment: {
        chainId: BigInt(l1Client.chain.id),
        label: 'local',
        portal: portal.portal.address.toString(),
        l2Token: portal.contract.address.toString(),
        rollupVersion: BigInt(rollupVersion),
        nameRegistry: EthAddress.ZERO.toString(),
        accountMetadataRegistry: EthAddress.ZERO.toString(),
        sipaFactory: EthAddress.ZERO.toString(),
        broadcaster: AztecAddress.ZERO.toString(),
        enclaveUrl: '',
        depositSubsidy: EthAddress.ZERO.toString(),
        withdrawalSubsidy: portal.withdrawalSubsidyAddress.toString(),
        proverSubsidy: portal.proverSubsidyAddress.toString(),
        plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress.toString(),
        operationExecutor: EthAddress.ZERO.toString(),
        fpcFunder: portal.fpcFunderAddress.toString(),
      },
      config: {
        readL1RpcUrl: getL1RpcUrl(rollupSetup),
        flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
        modes: ['epoch-proofs'],
        signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
        disableSubmission: false,
        allowUnprofitable: false,
      },
    });
  }, TIMEOUT);

  afterAll(async () => {
    await relayer?.stop();
    await rollupSetup?.teardown();
  });

  it(
    'proves the epoch prefix of a tipped withdrawal early, with the relayer as first prover',
    async () => {
      const provenBefore = await rollupSetup.rollup.getProvenCheckpointNumber();

      // The tiny tip goes first, so the prefix the large tip makes profitable to prove holds both withdrawals.
      logger.info(`Alice withdraws with proverTip=${TINY_PROVER_TIP}, then with proverTip=${PROVER_TIP}`);
      await portal.withdraw(alice, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT, 0n, TINY_PROVER_TIP);
      await portal.withdraw(alice, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT, 0n, PROVER_TIP);

      const provenAfter = await retryUntil(
        async () => {
          relayer.assertHealthy();
          const proven = await rollupSetup.rollup.getProvenCheckpointNumber();
          return proven > provenBefore ? proven : undefined;
        },
        'the relayer starter proving the epoch prefix',
        300,
        2,
      );
      // The prover node proves an epoch only after it ends, so a proof of the current epoch is the starter's.
      expect(await rollupSetup.rollup.getEpochNumberForCheckpoint(provenAfter)).toBe(
        await rollupSetup.rollup.getCurrentEpochNumber(),
      );

      const captures = await portal.portal.getFirstProverRecordedEvents({ checkpointNumber: provenAfter });
      expect(captures).toHaveLength(1);
      expect(captures[0].prover.toString()).toBe(relayerAddress.toString());
    },
    TIMEOUT,
  );

  it(
    'collects the prover tip, and never submits a claim whose tip is below its gas',
    async () => {
      // The collector waits out its confirmation depth before it claims, then pays the tip to the relayer key.
      await retryUntil(
        async () => {
          relayer.assertHealthy();
          return (await portal.getPublicTokenBalance(relayerAddress)) > 0n ? true : undefined;
        },
        'the relayer collecting its prover tip',
        600,
        2,
      );
      expect(await portal.getPublicTokenBalance(relayerAddress)).toBe(PROVER_TIP);

      // The publisher holds the batch for 15 confirmations, about a minute, and the collector polls every 30 s. So two
      // minutes hold a later poll that sees the tiny claim alone and prunes it: it adds more gas than it pays.
      await sleep(120_000);
      relayer.assertHealthy();
      expect(await portal.getPublicTokenBalance(relayerAddress)).toBe(PROVER_TIP);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT - PROVER_TIP);
    },
    TIMEOUT,
  );
});
