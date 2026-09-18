import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import type { TxReceipt } from '@aztec/stdlib/tx';

import { buildProcessWithdrawalRequest, buildProverClaim } from '@oxide/oxide-client/atlatl/index.js';
import { computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';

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

describe('Regular withdrawal', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let processorAddress: EthAddress;
  let receipt: TxReceipt;
  let archiveRoot: Fr;
  let bobBalanceBefore: bigint;
  let processorBalanceBefore: bigint;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'prover' });
    [alice] = rollupSetup.context.accounts;
    processorAddress = EthAddress.fromString(rollupSetup.context.deployL1ContractsValues.l1Client.account.address);
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });

    logger.info('Alice deposits');
    const sharedSecretSalt = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt);
    const { leafIndex: messageLeafIndex, messageKey } = event!;
    await rollupSetup.makeInboxMessageConsumable(messageKey);
    await portal.storeDeposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt, messageLeafIndex);

    bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
    processorBalanceBefore = await portal.getPublicTokenBalance(processorAddress);

    logger.info(
      `Alice initiates a withdraw of ${DEPOSIT_AMOUNT} with processorTip=${PROCESSOR_TIP}, proverTip=${PROVER_TIP}`,
    );
    const initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, PROCESSOR_TIP, PROVER_TIP);
    const effect = await rollupSetup.context.aztecNode.getTxEffect(initiation.receipt.txHash);
    const messageHash = computeWithdrawMessageHash(
      {
        l2Portal: portal.contract.address,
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
    'pays L1 recipient the amount minus tips and releases the escrowed processor tip through Pool',
    async () => {
      logger.info('Finalising on L1 through Pool.processWithdrawals');
      const request = await buildProcessWithdrawalRequest(
        {
          portal: portal.portal,
          chain: rollupSetup.context.aztecNode,
          signer: portal.signer,
          l2Token: portal.contract.address,
        },
        { txHash: receipt.txHash, archiveRoot, withdrawalIndex: 0 },
      );

      await portal.pool.processWithdrawals(portal.portal.address, portal.withdrawalSubsidyManagerAddress, [request], {
        waitForReceipt: true,
      });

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

      logger.info(`Claiming prover tip as ${prover.toString()} (proofLength=${proofLength})`);
      const proverClaim = await buildProverClaim(
        {
          portal: portal.portal,
          chain: rollupSetup.context.aztecNode,
          signer: portal.signer,
          l2Token: portal.contract.address,
        },
        { txHash: receipt.txHash, archiveRoot, withdrawalIndex: 0, proofLength },
      );
      const proverPool = await rollupSetup.poolAsProver(portal.pool, prover);
      await proverPool.processProverClaims(
        portal.portal.address,
        portal.withdrawalSubsidyManagerAddress,
        [proverClaim],
        { waitForReceipt: true },
      );

      expect((await portal.getPublicTokenBalance(prover)) - proverBalanceBefore).toBe(PROVER_TIP);
      expect(await portal.getPortalBalance()).toBe(0n);
    },
    TIMEOUT,
  );
});
