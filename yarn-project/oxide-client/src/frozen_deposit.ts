// Frozen-message refund client helpers: for an L1->L2 deposit whose claim never ran on L2
// before the portal froze, build the TEE-signed finalisation + real Noir proof and submit
// `OxidePortal.refundFrozenDeposit` to refund the locked ERC20 on L1.
//
// `l1Ops.refundFrozenDeposit` uses `buildFrozenDepositRefundProof` internally; the build is
// also exported standalone so callers that need to inspect / replay the artifacts across portal
// states (pre-freeze rejection, post-freeze submission, etc.) can split the build step from the
// submission step.
import { AztecAddress, CompleteAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';
import { MembershipWitness } from '@aztec/foundation/trees';
import { derivePublicKeyFromSecretKey } from '@aztec/stdlib/keys';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import {
  computeDepositMessageHash,
  computeSiloedDepositMessageNullifier,
} from '@oxide/oxide-lib/deposit_message_hashing.js';
import type { FrozenDepositRefundFinalizationOutput, TeeSigner } from '@oxide/oxide-lib/types.js';
import { generateFrozenDepositRefundProof } from '@oxide/refund-proof/index.js';

import type { ArchiveRef } from './archive_ref.js';
import { PermanentError } from './errors.js';
import { signFrozenDepositRefundAuth } from './refund_signature.js';

const logger = createLogger('oxide-client:frozen_deposit');

export async function buildFrozenDepositRefundProof(
  portal: OxidePortalContract,
  args: {
    node: AztecNode;
    signer: TeeSigner;
    l2Token: AztecAddress;
    archive: ArchiveRef;
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    l2RecipientAddressPreimage: CompleteAddress;
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
    messageKey: Fr;
    messageLeafIndex: bigint;
  },
): Promise<{ proof: Buffer; finalization: FrozenDepositRefundFinalizationOutput; publicInputs: Fr[] }> {
  if (!args.l2RecipientAddressPreimage.address.equals(args.l2Recipient)) {
    throw new PermanentError(
      `l2RecipientAddressPreimage.address ${args.l2RecipientAddressPreimage.address} does not match l2Recipient ${args.l2Recipient}`,
    );
  }

  const anchorBlockHeader = args.archive.checkpointEndBlockHeader;
  const anchorBlockHash = await anchorBlockHeader.hash();

  logger.info(
    `Building frozen-deposit-refund witness for deposit messageKey=${args.messageKey}, leafIndex=${args.messageLeafIndex}, amount=${args.amount} against archive ${args.archive.root}`,
  );

  // 1. L1->L2 message membership witness at the anchor block.
  const msgWitness = await args.node.getL1ToL2MessageMembershipWitness(anchorBlockHash, args.messageKey);
  if (!msgWitness) {
    throw new Error(`No L1->L2 membership witness for deposit message ${args.messageKey} at ${anchorBlockHash}`);
  }
  const [witnessLeafIndex, msgSiblingPath] = msgWitness;
  if (witnessLeafIndex !== args.messageLeafIndex) {
    throw new PermanentError(
      `Deposit witness leaf index ${witnessLeafIndex} does not match event leaf index ${args.messageLeafIndex}`,
    );
  }
  const msgSiblingPathTuple = msgSiblingPath.toTuple() as Tuple<Fr, typeof L1_TO_L2_MSG_TREE_HEIGHT>;
  const messageMembershipWitness = new MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>(
    L1_TO_L2_MSG_TREE_HEIGHT,
    args.messageLeafIndex,
    msgSiblingPathTuple,
  );

  const [l2Portal, rollupVersion] = await Promise.all([portal.getL2Portal(), portal.getRollupVersion()]);
  const messageHash = await computeDepositMessageHash(
    {
      l1Portal: portal.address,
      l1ChainId: portal.getChainId(),
      l2Portal,
      rollupVersion,
    },
    {
      sharedSecretSalt: args.sharedSecretSalt,
      recipient: args.l2Recipient,
      amount: args.amount,
      messageLeafIndex: new Fr(args.messageLeafIndex),
    },
  );
  const siloedNullifier = await computeSiloedDepositMessageNullifier(
    l2Portal,
    messageHash,
    args.l2RecipientMasterNullifierHidingKey,
  );
  const lowNullifierMembershipWitness = await args.node.getLowNullifierMembershipWitness(
    anchorBlockHash,
    siloedNullifier,
  );
  if (!lowNullifierMembershipWitness) {
    throw new Error(
      `Could not compute low-nullifier witness for deposit-message nullifier ${siloedNullifier} - the deposit may have already been claimed on L2.`,
    );
  }

  // 3. Anchor block must be in the freeze archive.
  const anchorBlockHashMembershipWitness = await args.node.getBlockHashMembershipWitness(
    args.archive.witnessReferenceBlockNumber,
    anchorBlockHash,
  );
  if (!anchorBlockHashMembershipWitness) {
    throw new Error(`Anchor block ${anchorBlockHash} is not in archive ${args.archive.root}`);
  }

  // 4. Second-authorization-factor signature under the L2 recipient's `tpk_m`. The TEE and the
  //    Noir circuit each recompute the same `messageHash` and the same `auth_message`, then verify
  //    this signature. Without `tsk_m`, knowledge of the deposit transcript alone is not enough to
  //    mint a refund proof.
  const l2RecipientTpkM = await derivePublicKeyFromSecretKey(args.l2RecipientMasterTaggingSecretKey);
  const authSignature = await signFrozenDepositRefundAuth(
    args.l2RecipientMasterTaggingSecretKey,
    l2RecipientTpkM,
    messageHash,
    args.l1Recipient,
    args.processorTip,
  );

  // 5. TEE attestation. The signer rebinds {l1Portal, l2Portal, chainId, rollupVersion} from its
  //    bound portal context, so the digest is implicitly bound to the right portal.
  const finalization = await args.signer.signFrozenDepositRefundFinalization({
    frozenArchiveRoot: args.archive.root,
    amount: args.amount,
    processorTip: args.processorTip,
    l1Recipient: args.l1Recipient,
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientTpkM,
    l2RecipientNhkM: args.l2RecipientMasterNullifierHidingKey,
    anchorBlockHeader,
    anchorBlockHashMembershipWitness,
    messageMembershipWitness,
    lowNullifierMembershipWitness,
    authSignature,
  });

  // 6. Noir proof over the same witness set.
  logger.info(`Generating real frozen-deposit-refund Noir proof`);
  const { proof, publicInputs } = await generateFrozenDepositRefundProof(
    {
      chainId: portal.getChainId(),
      rollupVersion: await portal.getRollupVersion(),
      l2Token: args.l2Token,
      archiveRoot: args.archive.root,
      amount: args.amount,
      processorTip: args.processorTip,
      l1Recipient: args.l1Recipient,
      blockHeader: anchorBlockHeader,
      blockHeaderArchiveSiblingPath: anchorBlockHashMembershipWitness.siblingPath as Tuple<Fr, typeof ARCHIVE_HEIGHT>,
      l1Portal: portal.address,
      sharedSecretSalt: args.sharedSecretSalt,
      l2Recipient: args.l2Recipient,
      l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
      messageLeafIndex: new Fr(args.messageLeafIndex),
      messageMembershipSiblingPath: msgSiblingPathTuple,
      lowNullifierPreimage: lowNullifierMembershipWitness.leafPreimage,
      lowNullifierMembershipWitness: lowNullifierMembershipWitness.withoutPreimage(),
      l2RecipientTpkM,
      l2RecipientNhkM: args.l2RecipientMasterNullifierHidingKey,
      authSignature,
    },
    { logger },
  );
  logger.info(`Generated frozen-deposit-refund proof (${proof.length} bytes)`);

  return { proof, finalization, publicInputs };
}
