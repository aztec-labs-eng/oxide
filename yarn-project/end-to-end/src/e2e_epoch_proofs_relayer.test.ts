import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { retryUntil } from '@aztec-labs/foundation/retry';
import { createProverNodeAdminClient } from '@aztec-labs/stdlib/interfaces/server';

import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { privateKeyToAccount } from 'viem/accounts';

import { getL1PrivateKey, getL1RpcUrl } from './test_utils/l1/l1.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RelayerHarness, relayerDeploymentFor } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 900_000;

// Under the test portal's transaction amount cap (`TX_AMOUNT_CAP` in `portal_factory.ts`).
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
  let broadcaster: BroadcasterContract;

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
    // The relayer discovers a withdrawal only through the request that its initiation tx broadcasts.
    ({ contract: broadcaster } = await BroadcasterContract.deploy(rollupSetup.context.wallet).send({ from: alice }));

    relayer = await RelayerHarness.start({
      rollupSetup,
      tempDirPrefix: 'oxide-epoch-proofs-e2e-',
      relayerPrivateKey,
      teeSigner: portal.signer,
      serveProverNode: true,
      deployment: relayerDeploymentFor(portal, rollupSetup, { broadcaster: broadcaster.address.toString() }),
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
    'proves a tipped withdrawal early, and claims only the prover tip that pays for its gas',
    async () => {
      const provenBefore = await rollupSetup.rollup.getProvenCheckpointNumber();
      // The prover node refuses a call without its API key, so the early proof below shows that the relayer sends it.
      await expect(createProverNodeAdminClient(relayer.proverNodeUrl!).getJobs()).rejects.toThrow(/Error 401/);

      // One tx holds both withdrawals, so the prefix that the large tip makes profitable to prove holds the tiny one.
      logger.info(`Alice withdraws with proverTip=${TINY_PROVER_TIP} and proverTip=${PROVER_TIP} in one tx`);
      const finalizationRequestTarget = portal.finalizationRequestTarget(broadcaster);
      const { receipt } = await portal
        .withdrawOps(alice, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT, 0n, TINY_PROVER_TIP, { finalizationRequestTarget })
        .withdrawOps(alice, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT, 0n, PROVER_TIP, { finalizationRequestTarget })
        .submit(alice);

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
      await rollupSetup.assertReceiptProven(receipt);

      // The rollup records the prover of the proof that moved the tip to `provenAfter`.
      const firstProver = await rollupSetup.rollup.getContract().read.getFirstProvenBy([BigInt(provenAfter)]);
      expect(firstProver.toLowerCase()).toBe(relayerAddress.toString().toLowerCase());

      // The collector waits out its confirmation depth before it claims, then pays the tips to the relayer key.
      await retryUntil(
        async () => {
          relayer.assertHealthy();
          return (await portal.getPublicTokenBalance(relayerAddress)) > 0n ? true : undefined;
        },
        'the relayer collecting its prover tip',
        600,
        2,
      );
      // The collector backlogs all claims of a captured range at once, so the batch it paid was priced with the tiny
      // claim in the backlog. It left that claim out, because the claim adds more gas than it pays.
      expect(await portal.getPublicTokenBalance(relayerAddress)).toBe(PROVER_TIP);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT - PROVER_TIP);
    },
    TIMEOUT,
  );
});
