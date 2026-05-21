// Frozen-message escape-door client helpers: for an L1->L2 deposit whose claim never ran on L2
// before the portal froze, build the TEE-signed finalisation + real Noir proof and submit
// `TEEPortal.withdrawFrozenMessage` to refund the locked ERC20 on L1.
//
// `l1Ops.withdrawFrozenMessage` uses `buildFrozenMessageEscapeDoorProof` internally; the build is
// also exported standalone so callers that need to inspect / replay the artifacts across portal
// states (pre-freeze rejection, post-freeze submission, etc.) can split the build step from the
// submission step.
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';
import { MembershipWitness } from '@aztec/foundation/trees';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import { computeL1ToL2MessageNullifier } from '@aztec/stdlib/hash';
import { L1Actor, L1ToL2Message, L2Actor } from '@aztec/stdlib/messaging';

import { generateFrozenMessageEscapeDoorProof } from '@oxide/escape-door-proof/index.js';
import type { TEEPortalContract } from '@oxide/l1-contracts';
import { computeStealthRecipientHash, getClaimContentHash } from '@oxide/oxide-lib/content_hash.js';
import {
  BRIDGE_CONSTANT_SECRET,
  BRIDGE_CONSTANT_SECRET_HASH,
  type FrozenMessageEscapeDoorFinalizationOutput,
  type TeeSigner,
} from '@oxide/oxide-lib/types.js';

import type { ArchiveRef } from './archive_ref.js';
import { signFrozenMessageExitAuth } from './escape_door_signature.js';

const logger = createLogger('oxide-client:frozen_message');

/**
 * Build the TEE-signed `finalization` and the real frozen-message-escape-door Noir proof against
 * `archive` (the freeze archive). Pure client-side — no L1 calls. Pair with
 * `portal.withdrawFrozenMessage(...)` (or `l1Ops.withdrawFrozenMessage`) to submit.
 *
 * The caller supplies the original deposit's `(sharedSecret, l2Recipient, amount, messageKey,
 * messageLeafIndex)`; the helper looks up the inbox membership witness and the low-nullifier
 * non-inclusion witness at the freeze archive's anchor block, then signs and proves.
 */
export async function buildFrozenMessageEscapeDoorProof(
  portal: TEEPortalContract,
  args: {
    node: AztecNode;
    signer: TeeSigner;
    /** L2 token contract address. Bound into the deposit's L1->L2 message hash. */
    contract: AztecAddress;
    /** Pinned freeze archive the proof + signature verify against. */
    archive: ArchiveRef;
    /** L1 address that will be refunded. Prover-chosen; same trust model as the frozen-notes route. */
    l1Recipient: EthAddress;
    /** Original deposit's locked amount. Must equal what the L1 portal escrowed. */
    amount: bigint;
    /** Stealth secret the depositor passed at deposit time. */
    sharedSecret: Fr;
    /** L2 recipient bound into the deposit's stealth recipient hash. */
    l2Recipient: AztecAddress;
    /**
     * `l2Recipient`'s full address preimage (publicKeys + partialAddress). The circuit asserts
     * `compute(publicKeys, partialAddress) == l2Recipient`. Must match `l2Recipient`.
     */
    l2RecipientAddressPreimage: CompleteAddress;
    /**
     * `l2Recipient`'s master tagging secret key (`tsk_m`). Used to produce the second-factor
     * Schnorr signature the circuit verifies under `tpk_m`.
     */
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    /** `messageKey` from the deposit's `Deposit` event. */
    messageKey: Fr;
    /** `leafIndex` from the deposit's `Deposit` event. */
    messageLeafIndex: bigint;
  },
): Promise<{ proof: Buffer; finalization: FrozenMessageEscapeDoorFinalizationOutput }> {
  if (!args.l2RecipientAddressPreimage.address.equals(args.l2Recipient)) {
    throw new Error(
      `l2RecipientAddressPreimage.address ${args.l2RecipientAddressPreimage.address} does not match l2Recipient ${args.l2Recipient}`,
    );
  }

  const anchorBlock = args.archive.checkpointEndBlock;
  const anchorBlockHash = await anchorBlock.hash();

  logger.info(
    `Building frozen-message-escape-door witness for deposit messageKey=${args.messageKey}, leafIndex=${args.messageLeafIndex}, amount=${args.amount} against archive ${args.archive.root}`,
  );

  // 1. L1->L2 message membership witness at the anchor block.
  const msgWitness = await args.node.getL1ToL2MessageMembershipWitness(anchorBlockHash, args.messageKey);
  if (!msgWitness) {
    throw new Error(`No L1->L2 membership witness for deposit message ${args.messageKey} at ${anchorBlockHash}`);
  }
  const [witnessLeafIndex, msgSiblingPath] = msgWitness;
  if (witnessLeafIndex !== args.messageLeafIndex) {
    throw new Error(
      `Deposit witness leaf index ${witnessLeafIndex} does not match event leaf index ${args.messageLeafIndex}`,
    );
  }
  const msgSiblingPathTuple = msgSiblingPath.toTuple() as Tuple<Fr, typeof L1_TO_L2_MSG_TREE_HEIGHT>;
  const messageMembershipWitness = new MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>(
    L1_TO_L2_MSG_TREE_HEIGHT,
    args.messageLeafIndex,
    msgSiblingPathTuple,
  );

  // 2. Recompute the L1->L2 message hash (used both for the siloed claim nullifier and for the
  //    second-factor signature), then query the low-leaf non-inclusion witness for the nullifier
  //    at the anchor block. If the deposit was already claimed on L2 before freeze, this query
  //    fails (the nullifier IS in the tree) and the refund correctly can't proceed.
  const l2Bridge = AztecAddress.fromField(await portal.getL2Bridge());
  const { messageHash, siloedNullifier } = await recomputeClaimWitness({
    portal,
    l2Bridge,
    sharedSecret: args.sharedSecret,
    l2Recipient: args.l2Recipient,
    amount: args.amount,
    messageLeafIndex: args.messageLeafIndex,
  });
  const lowNullifierMembershipWitness = await args.node.getLowNullifierMembershipWitness(
    anchorBlockHash,
    siloedNullifier,
  );
  if (!lowNullifierMembershipWitness) {
    throw new Error(
      `Could not compute low-nullifier witness for claim nullifier ${siloedNullifier} - the deposit may have already been claimed on L2.`,
    );
  }

  // 3. Anchor block must be in the freeze archive. The witness-reference block (whose
  //    `lastArchive.root == archive.root`) carries that witness.
  const archiveAnchorBlockHash = await args.archive.witnessReferenceBlock.hash();
  const anchorBlockHashMembershipWitness = await args.node.getBlockHashMembershipWitness(
    archiveAnchorBlockHash,
    anchorBlockHash,
  );
  if (!anchorBlockHashMembershipWitness) {
    throw new Error(`Anchor block ${anchorBlockHash} is not in archive ${args.archive.root}`);
  }

  // 4. TEE attestation. The signer rebinds {l1Portal, l2Bridge, chainId, rollupVersion} from its
  //    bound bridge context, so the digest is implicitly bound to the right portal.
  const finalization = await args.signer.signFrozenMessageEscapeDoorFinalization({
    archiveRoot: args.archive.root,
    amount: args.amount,
    l1Recipient: args.l1Recipient,
    sharedSecret: args.sharedSecret,
    l2Recipient: args.l2Recipient,
    messageLeafIndex: new Fr(args.messageLeafIndex),
    anchorBlockHeader: anchorBlock.header,
    anchorBlockHashMembershipWitness,
    messageMembershipWitness,
    lowNullifierMembershipWitness,
  });

  // 5. Second-authorization-factor signature under the L2 recipient's `tpk_m`. The Noir circuit
  //    recomputes the same `messageHash` and the same `auth_message`, then verifies this signature.
  //    Without `tsk_m`, knowledge of the deposit transcript alone is no longer sufficient to mint
  //    a refund proof.
  const signature = await signFrozenMessageExitAuth(
    args.l2RecipientMasterTaggingSecretKey,
    args.l2RecipientAddressPreimage.publicKeys.masterTaggingPublicKey,
    messageHash,
    args.l1Recipient,
  );

  // 6. Noir proof over the same witness set.
  logger.info(`Generating real frozen-message-escape-door Noir proof`);
  const proof = await generateFrozenMessageEscapeDoorProof(
    {
      chainId: portal.getChainId(),
      rollupVersion: await portal.getRollupVersion(),
      contractAddress: args.contract,
      archiveRoot: args.archive.root,
      amount: args.amount,
      l1Recipient: args.l1Recipient,
      blockHeader: anchorBlock.header,
      blockHeaderArchiveSiblingPath: anchorBlockHashMembershipWitness.siblingPath as Tuple<Fr, typeof ARCHIVE_HEIGHT>,
      l1Portal: portal.address,
      sharedSecret: args.sharedSecret,
      l2Recipient: args.l2Recipient,
      l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
      messageLeafIndex: new Fr(args.messageLeafIndex),
      messageMembershipSiblingPath: msgSiblingPathTuple,
      lowNullifierPreimage: lowNullifierMembershipWitness.leafPreimage,
      lowNullifierMembershipWitness: lowNullifierMembershipWitness.withoutPreimage(),
      signature,
    },
    { logger },
  );
  logger.info(`Generated frozen-message-escape-door proof (${proof.length} bytes)`);

  return { proof, finalization };
}

/** Recompute the L1->L2 message hash + the siloed claim nullifier that `consume_l1_to_l2_message`
 *  would emit on L2. Matches the recomputation inside `LocalTeeSigner.signFrozenMessageEscapeDoorFinalization`
 *  and the Noir circuit. */
async function recomputeClaimWitness(args: {
  portal: TEEPortalContract;
  l2Bridge: AztecAddress;
  sharedSecret: Fr;
  l2Recipient: AztecAddress;
  amount: bigint;
  messageLeafIndex: bigint;
}): Promise<{ messageHash: Fr; siloedNullifier: Fr }> {
  const chainId = args.portal.getChainId();
  const rollupVersion = await args.portal.getRollupVersion();
  const recipientHash = computeStealthRecipientHash(args.sharedSecret, args.l2Recipient, args.portal.address, chainId);
  const contentHash = getClaimContentHash(recipientHash, args.amount);
  const message = new L1ToL2Message(
    new L1Actor(args.portal.address, Number(chainId)),
    new L2Actor(args.l2Bridge, Number(rollupVersion)),
    contentHash,
    BRIDGE_CONSTANT_SECRET_HASH,
    new Fr(args.messageLeafIndex),
  );
  const messageHash = message.hash();
  const siloedNullifier = await computeL1ToL2MessageNullifier(args.l2Bridge, messageHash, BRIDGE_CONSTANT_SECRET);
  return { messageHash, siloedNullifier };
}
