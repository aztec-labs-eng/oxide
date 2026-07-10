import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import type { TxReceipt } from '@aztec/stdlib/tx';

import { buildProcessRefundWithdrawalRequest, buildRefundProverClaim } from '@oxide/oxide-client/atlatl/index.js';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const PROCESSOR_TIP = 30n;
const PROVER_TIP = 70n;
const NET_AMOUNT = DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('Refund withdrawal', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let processorAddress: EthAddress;
  let receipt: TxReceipt;
  let freezeArchiveRoot: Fr;
  let bobBalanceBefore: bigint;
  let processorBalanceBefore: bigint;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [alice] = rollupSetup.context.accounts;
    processorAddress = EthAddress.fromString(rollupSetup.context.deployL1ContractsValues.l1Client.account.address);
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });

    logger.info('Alice deposits');
    const messageSecret = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
    const { leafIndex: messageLeafIndex, messageKey } = event!;
    await rollupSetup.makeInboxMessageConsumable(messageKey);
    await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex);

    bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
    processorBalanceBefore = await portal.getPublicTokenBalance(processorAddress);

    logger.info(
      `Alice initiates a withdraw of ${DEPOSIT_AMOUNT} with processorTip=${PROCESSOR_TIP}, proverTip=${PROVER_TIP}`,
    );
    const initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, PROCESSOR_TIP, PROVER_TIP);
    await rollupSetup.waitForReceiptProven(initiation.receipt);
    receipt = initiation.receipt;

    logger.info('Freezing the Portal — refund branch becomes the only path for this epoch');
    freezeArchiveRoot = await portal.freeze();
    // Freeze captures the current proven checkpoint without producing an L2 block, so no
    // witness-reference successor exists yet. Nudge the sequencer before `resolveArchive` in
    // the refund builders runs.
    await portal.ensureFreezeArchiveResolvable();
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'pays L1 recipient the amount minus tips and releases the escrowed processor tip through Pool',
    async () => {
      logger.info('Finalising on L1 through Pool.processWithdrawals (refund branch)');
      const request = await buildProcessRefundWithdrawalRequest(
        {
          portal: portal.portal,
          node: rollupSetup.context.aztecNode,
          signer: portal.signer,
          l2Token: portal.contract.address,
        },
        { txHash: receipt.txHash, archiveRoot: freezeArchiveRoot, withdrawalIndex: 0 },
      );

      await portal.pool.processWithdrawals(
        portal.portal.address,
        portal.subsidyManagerAddress,
        [request],
        { perOp: 0n, batch: 0n },
        {
          waitForReceipt: true,
        },
      );

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(NET_AMOUNT);
      expect((await portal.getPublicTokenBalance(processorAddress)) - processorBalanceBefore).toBe(PROCESSOR_TIP);
      expect(await portal.getPortalBalance()).toBe(PROVER_TIP);
    },
    TIMEOUT,
  );

  it(
    'releases the escrowed prover tip through Pool',
    async () => {
      logger.info('Resolving prover address + proof length from rollup events / hasSubmitted');
      const { prover, proofLength } = await rollupSetup.findProverSubmissionForReceipt(receipt);
      const proverBalanceBefore = await portal.getPublicTokenBalance(prover);

      logger.info(`Building refund prover claim for ${prover.toString()} (proofLength=${proofLength})`);
      const proverClaim = await buildRefundProverClaim(
        {
          portal: portal.portal,
          node: rollupSetup.context.aztecNode,
          signer: portal.signer,
          l2Token: portal.contract.address,
        },
        { txHash: receipt.txHash, archiveRoot: freezeArchiveRoot, withdrawalIndex: 0, prover, proofLength },
      );
      await portal.pool.processProverClaims(
        portal.portal.address,
        portal.subsidyManagerAddress,
        prover,
        [proverClaim],
        { perOp: 0n, batch: 0n },
        { waitForReceipt: true },
      );

      expect((await portal.getPublicTokenBalance(prover)) - proverBalanceBefore).toBe(PROVER_TIP);
      expect(await portal.getPortalBalance()).toBe(0n);
    },
    TIMEOUT,
  );
});
