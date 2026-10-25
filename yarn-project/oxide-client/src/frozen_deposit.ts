// Frozen-message refund client helpers: for an L1->L2 deposit that was never spent on L2
// before the portal froze, build the TEE-signed finalisation + real Noir proof and submit
// `OxidePortal.refundFrozenDeposit` to refund the locked ERC20 on L1.
//
// `l1Ops.refundFrozenDeposit` uses `buildFrozenDepositRefundProof` internally; the build is
// also exported standalone so callers that need to inspect / replay the artifacts across portal
// states (pre-freeze rejection, post-freeze submission, etc.) can split the build step from the
// submission step.
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec-labs/aztec.js/fields';
import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import type { Tuple } from '@aztec-labs/foundation/serialize';
import { MembershipWitness } from '@aztec-labs/foundation/trees';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import type { RefundDestinationSignature, RefundOwner } from '@oxide/oxide-lib/refund_destination_signature.js';
import type { FrozenDepositRefundFinalizationOutput, TeeSigner } from '@oxide/oxide-lib/types.js';
import { generateFrozenDepositRefundProof } from '@oxide/refund-proof/index.js';

import type { ArchiveRef } from './archive_ref.js';
import type { ChainDataSource } from './chain_data_source.js';
import { computeDepositRefundNullifier, getFrozenDepositMessageSiblingPath } from './deposit_refund_eligibility.js';
import { assertOwnerSignedRefundDestination } from './sign_refund_destination.js';

const logger = createLogger('oxide-client:frozen_deposit');

export async function buildFrozenDepositRefundProof(
  portal: OxidePortalContract,
  args: {
    chain: ChainDataSource;
    signer: TeeSigner;
    archive: ArchiveRef;
    executor: EthAddress;
    amount: bigint;
    userPayloadHash: Fr;
    sharedSecretSalt: Fr;
    l2Recipient: RefundOwner;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
    messageKey: Fr;
    messageLeafIndex: bigint;
    refundDestinationSignature: RefundDestinationSignature;
  },
): Promise<{ proof: Buffer; finalization: FrozenDepositRefundFinalizationOutput; publicInputs: Fr[] }> {
  const l2Recipient: AztecAddress = args.l2Recipient.address;
  await assertOwnerSignedRefundDestination(
    args.l2Recipient,
    args.executor,
    args.userPayloadHash,
    args.refundDestinationSignature,
  );

  const frozenTip = args.archive.checkpointEndBlockHeader;
  const frozenTipHash = await frozenTip.hash();

  logger.info(
    `Building frozen-deposit-refund witness for deposit messageKey=${args.messageKey}, leafIndex=${args.messageLeafIndex}, amount=${args.amount} against archive ${args.archive.root}`,
  );

  // 1. L1->L2 message membership witness at the frozen tip.
  const deposit = {
    messageKey: args.messageKey,
    messageLeafIndex: args.messageLeafIndex,
    sharedSecretSalt: args.sharedSecretSalt,
    amount: args.amount,
    recipient: args.l2Recipient,
    recipientMasterNullifierHidingKey: args.l2RecipientMasterNullifierHidingKey,
  };
  const portalDomain = await portal.getPortalDomain();
  const { siloedNullifier } = await computeDepositRefundNullifier(portalDomain, deposit);
  const msgSiblingPath = await getFrozenDepositMessageSiblingPath(args.chain, frozenTip, deposit);
  const msgSiblingPathTuple = msgSiblingPath.toTuple() as Tuple<Fr, typeof L1_TO_L2_MSG_TREE_HEIGHT>;
  const messageMembershipWitness = new MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>(
    L1_TO_L2_MSG_TREE_HEIGHT,
    args.messageLeafIndex,
    msgSiblingPathTuple,
  );

  // 2. The siloed deposit nullifier must not be in the nullifier tree at the frozen tip.
  const lowNullifierMembershipWitness = await args.chain.getLowNullifierMembershipWitness(
    frozenTipHash,
    siloedNullifier,
  );
  if (!lowNullifierMembershipWitness) {
    throw new Error(
      `Could not compute low-nullifier witness for deposit-message nullifier ${siloedNullifier} - the deposit may have already been spent on L2.`,
    );
  }

  // 3. Frozen tip must be in the freeze archive. The freeze archive is the archive after the frozen tip, so the
  //    witness exists although the chain stopped at that tip.
  const frozenTipMembershipWitness = await args.chain.getBlockHashMembershipWitnessAtArchive(
    { archive: args.archive.root },
    frozenTipHash,
  );
  if (!frozenTipMembershipWitness) {
    throw new Error(`Frozen tip ${frozenTipHash} is not in archive ${args.archive.root}`);
  }

  // 4. TEE attestation. L1 rebuilds the digest from its own storage, so a signature made for
  //    another portal does not verify.
  const finalization = await args.signer.signFrozenDepositRefundFinalization({
    frozenArchiveRoot: args.archive.root,
    amount: args.amount,
    userPayloadHash: args.userPayloadHash,
    executor: args.executor,
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient,
    l2RecipientPublicKeys: args.l2Recipient.publicKeys,
    l2RecipientInstance: args.l2Recipient.instance,
    l2RecipientNhkM: args.l2RecipientMasterNullifierHidingKey,
    frozenTip,
    frozenTipMembershipWitness,
    messageMembershipWitness,
    lowNullifierMembershipWitness,
    refundDestinationSignature: args.refundDestinationSignature,
  });

  // 5. Noir proof over the same witness set.
  logger.info(`Generating real frozen-deposit-refund Noir proof`);
  const { proof, publicInputs } = await generateFrozenDepositRefundProof(
    {
      chainId: portalDomain.l1ChainId,
      rollupVersion: portalDomain.rollupVersion,
      l2Token: portalDomain.l2Token,
      archiveRoot: args.archive.root,
      amount: args.amount,
      userPayloadHash: args.userPayloadHash,
      executor: args.executor,
      frozenTip,
      frozenTipSiblingPath: frozenTipMembershipWitness.siblingPath as Tuple<Fr, typeof ARCHIVE_HEIGHT>,
      l1Portal: portalDomain.l1Portal,
      sharedSecretSalt: args.sharedSecretSalt,
      l2Recipient,
      l2RecipientPublicKeys: args.l2Recipient.publicKeys,
      l2RecipientInstance: args.l2Recipient.instance,
      l2RecipientNhkM: args.l2RecipientMasterNullifierHidingKey,
      messageLeafIndex: new Fr(args.messageLeafIndex),
      messageMembershipSiblingPath: msgSiblingPathTuple,
      lowNullifierPreimage: lowNullifierMembershipWitness.leafPreimage,
      lowNullifierMembershipWitness: lowNullifierMembershipWitness.withoutPreimage(),
      refundDestinationSignature: args.refundDestinationSignature,
    },
    { logger },
  );
  logger.info(`Generated frozen-deposit-refund proof (${proof.length} bytes)`);

  return { proof, finalization, publicInputs };
}
