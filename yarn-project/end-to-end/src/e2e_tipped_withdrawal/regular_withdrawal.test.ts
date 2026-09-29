import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import type { TxReceipt } from '@aztec-labs/stdlib/tx';

import { computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal/portal.js';
import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { buildProverClaimFor, claimProverTips } from '../test_utils/portal/prover_claims.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const RELAYER_TIP = 30n;
const PROVER_TIP = 70n;
const NET_AMOUNT = DEPOSIT_AMOUNT - RELAYER_TIP - PROVER_TIP;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('Regular withdrawal', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let relayerAddress: EthAddress;
  let receipt: TxReceipt;
  let archiveRoot: Fr;
  let bobBalanceBefore: bigint;
  let relayerBalanceBefore: bigint;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'prover' });
    [alice] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });
    // The L1 account that finalizes the withdrawal receives the relayer tip.
    relayerAddress = portal.l1Account();

    logger.info('Alice deposits');
    await portal.depositAndStore(alice, DEPOSIT_AMOUNT);

    bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
    relayerBalanceBefore = await portal.getPublicTokenBalance(relayerAddress);

    logger.info(
      `Alice initiates a withdraw of ${DEPOSIT_AMOUNT} with relayerTip=${RELAYER_TIP}, proverTip=${PROVER_TIP}`,
    );
    const initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, RELAYER_TIP, PROVER_TIP);
    const effect = await rollupSetup.context.aztecNode.getTxEffect(initiation.receipt.txHash);
    const messageHash = computeWithdrawMessageHash(
      {
        l2Token: portal.contract.address,
        l1Portal: portal.portal.address,
        rollupVersion: await portal.portal.getRollupVersion(),
        l1ChainId: portal.portal.getChainId(),
      },
      initiation.tokenOperation.withdrawals[0],
    );
    expect(effect?.data.l2ToL1Msgs.map(message => message.toString())).toContain(messageHash.toString());
    await rollupSetup.waitForReceiptProven(initiation.receipt);
    receipt = initiation.receipt;
    archiveRoot = await rollupSetup.getArchiveRootForReceipt(receipt);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'pays the L1 recipient and the relayer tip recipient',
    async () => {
      logger.info('Finalising on L1 through OxidePortal.withdraw');
      await portal.completeWithdrawPublished(receipt.txHash, 0, { archiveRoot });

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(NET_AMOUNT);
      expect((await portal.getPublicTokenBalance(relayerAddress)) - relayerBalanceBefore).toBe(RELAYER_TIP);
      expect(await portal.getPortalBalance()).toBe(PROVER_TIP);
    },
    TIMEOUT,
  );

  it(
    'releases the escrowed prover tip through Portal',
    async () => {
      logger.info('Resolving prover address + proof length from rollup events / hasSubmitted');
      const { prover, claim } = await buildProverClaimFor(rollupSetup, portal, receipt, archiveRoot);
      const proverBalanceBefore = await portal.getPublicTokenBalance(prover);

      logger.info(`Claiming the prover tip for ${prover.toString()}`);
      await claimProverTips(rollupSetup, portal, prover, [claim]);

      expect((await portal.getPublicTokenBalance(prover)) - proverBalanceBefore).toBe(PROVER_TIP);
      expect(await portal.getPortalBalance()).toBe(0n);
    },
    TIMEOUT,
  );
});
