import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import type { TxReceipt } from '@aztec/stdlib/tx';

import { buildProverClaim } from '@oxide/oxide-client/atlatl/index.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';
import { encodePlainRelayerPayload, encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const RELAYER_TIP = 30n;
const PROVER_TIP = 70n;
/** The flat FPC cut the harness names in the withdrawal payload, paid by the executor to the harness funder. */
const FPC_CUT = 20n;
const NET_AMOUNT = DEPOSIT_AMOUNT - RELAYER_TIP - PROVER_TIP - FPC_CUT;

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
    relayerAddress = EthAddress.fromString(rollupSetup.context.deployL1ContractsValues.l1Client.account.address);
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT, fpcCut: FPC_CUT });

    logger.info('Alice deposits');
    const sharedSecretSalt = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt);
    const { leafIndex: messageLeafIndex, messageKey } = event!;
    await rollupSetup.makeInboxMessageConsumable(messageKey);
    await portal.storeDeposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt, messageLeafIndex);

    bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
    relayerBalanceBefore = await portal.getPublicTokenBalance(relayerAddress);

    logger.info(
      `Alice initiates a withdraw of ${DEPOSIT_AMOUNT} with relayerTip=${RELAYER_TIP}, proverTip=${PROVER_TIP}`,
    );
    const initiation = await portal.withdraw(alice, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, RELAYER_TIP, PROVER_TIP);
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
    'pays the L1 recipient, the relayer tip recipient and the FPC beneficiary',
    async () => {
      const funderBalanceBefore = await portal.getPublicTokenBalance(portal.fpcFunderAddress);
      logger.info('Finalising on L1 through OxidePortal.withdraw');
      await l1Ops.withdrawPublished(
        {
          portal: portal.portal,
          chain: rollupSetup.context.aztecNode,
          signer: portal.signer,
          l2Token: portal.contract.address,
        },
        {
          txHash: receipt.txHash,
          archiveRoot,
          withdrawalIndex: 0,
          // The payload the L2 withdraw committed to: the harness named its funder and cut in it.
          userPayload: encodePlainWithdrawalPayload({
            recipient: BOB_L1_RECIPIENT,
            relayerTip: RELAYER_TIP,
            fpcBeneficiary: portal.fpcFunderAddress,
            fpcCut: portal.fpcCut,
          }),
          relayerPayload: encodePlainRelayerPayload({
            tipRecipient: relayerAddress,
            withdrawalSubsidy: EthAddress.ZERO,
          }),
        },
        { waitForReceipt: true },
      );

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(NET_AMOUNT);
      expect((await portal.getPublicTokenBalance(relayerAddress)) - relayerBalanceBefore).toBe(RELAYER_TIP);
      expect((await portal.getPublicTokenBalance(portal.fpcFunderAddress)) - funderBalanceBefore).toBe(FPC_CUT);
      expect(await portal.getPortalBalance()).toBe(PROVER_TIP);
    },
    TIMEOUT,
  );

  it(
    'releases the escrowed prover tip through Portal',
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
      const proverPortal = await rollupSetup.portalAsProver(portal.portal, prover);
      await proverPortal.claimProverTips(portal.proverSubsidyAddress, [proverClaim], {
        waitForReceipt: true,
      });

      expect((await portal.getPublicTokenBalance(prover)) - proverBalanceBefore).toBe(PROVER_TIP);
      expect(await portal.getPortalBalance()).toBe(0n);
    },
    TIMEOUT,
  );
});
