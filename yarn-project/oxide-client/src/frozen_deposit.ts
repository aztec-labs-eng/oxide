// Frozen-message refund client helpers: for an L1->L2 deposit whose claim never ran on L2
// before the portal froze, build the TEE-signed finalisation + real Noir proof and submit
// `TEEPortal.refundFrozenDeposit` to refund the locked ERC20 on L1.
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

import type { TEEPortalContract } from '@oxide/l1-contracts';
import { computeClaimMessageHash, computeClaimMessageNullifier } from '@oxide/oxide-lib/hash.js';
import type { FrozenDepositRefundFinalizationOutput, TeeSigner } from '@oxide/oxide-lib/types.js';
import { generateFrozenDepositRefundProof } from '@oxide/refund-proof/index.js';

import type { ArchiveRef } from './archive_ref.js';
import { signFrozenDepositRefundAuth } from './refund_signature.js';

const logger = createLogger('oxide-client:frozen_deposit');

/**
 * Build the TEE-signed `finalization` and the real frozen-deposit-refund Noir proof against
 * `archive` (the freeze archive). Pure client-side — no L1 calls. Pair with
 * `portal.refundFrozenDeposit(...)` (or `l1Ops.refundFrozenDeposit`) to submit.
 *
 * The caller supplies the original deposit's `(messageSecret, l2Recipient, amount, messageKey,
 * messageLeafIndex)`; the helper looks up the inbox membership witness and the low-nullifier
 * non-inclusion witness at the freeze archive's anchor block, then signs and proves.
 */
export async function buildFrozenDepositRefundProof(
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
    /** User-funded tip the L1 portal deducts from `amount` and pays to whoever submits the refund tx. */
    processorTip: bigint;
    /** Stealth secret the depositor passed at deposit time. */
    messageSecret: Fr;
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
): Promise<{ proof: Buffer; finalization: FrozenDepositRefundFinalizationOutput }> {
  if (!args.l2RecipientAddressPreimage.address.equals(args.l2Recipient)) {
    throw new Error(
      `l2RecipientAddressPreimage.address ${args.l2RecipientAddressPreimage.address} does not match l2Recipient ${args.l2Recipient}`,
    );
  }

  const anchorBlock = args.archive.checkpointEndBlock;
  const anchorBlockHash = await anchorBlock.hash();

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
  const l2Portal = AztecAddress.fromField(await portal.getL2Portal());
  const portalContext = {
    l1Portal: portal.address,
    l1ChainId: portal.getChainId(),
    l2Portal,
    rollupVersion: await portal.getRollupVersion(),
  };
  const messageHash = computeClaimMessageHash(portalContext, {
    messageSecret: args.messageSecret,
    recipient: args.l2Recipient,
    amount: args.amount,
    messageLeafIndex: new Fr(args.messageLeafIndex),
  });
  const claimNullifier = await computeClaimMessageNullifier(portalContext.l2Portal, messageHash);
  const lowNullifierMembershipWitness = await args.node.getLowNullifierMembershipWitness(
    anchorBlockHash,
    claimNullifier,
  );
  if (!lowNullifierMembershipWitness) {
    throw new Error(
      `Could not compute low-nullifier witness for claim nullifier ${claimNullifier} - the deposit may have already been claimed on L2.`,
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
  );

  // 5. TEE attestation. The signer rebinds {l1Portal, l2Portal, chainId, rollupVersion} from its
  //    bound portal context, so the digest is implicitly bound to the right portal.
  const finalization = await args.signer.signFrozenDepositRefundFinalization({
    archiveRoot: args.archive.root,
    amount: args.amount,
    processorTip: args.processorTip,
    l1Recipient: args.l1Recipient,
    messageSecret: args.messageSecret,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientTpkM,
    anchorBlockHeader: anchorBlock.header,
    anchorBlockHashMembershipWitness,
    messageMembershipWitness,
    lowNullifierMembershipWitness,
    authSignature,
  });

  // 6. Noir proof over the same witness set.
  logger.info(`Generating real frozen-deposit-refund Noir proof`);
  const proof = await generateFrozenDepositRefundProof(
    {
      chainId: portal.getChainId(),
      rollupVersion: await portal.getRollupVersion(),
      l2Token: args.contract,
      archiveRoot: args.archive.root,
      amount: args.amount,
      processorTip: args.processorTip,
      l1Recipient: args.l1Recipient,
      blockHeader: anchorBlock.header,
      blockHeaderArchiveSiblingPath: anchorBlockHashMembershipWitness.siblingPath as Tuple<Fr, typeof ARCHIVE_HEIGHT>,
      l1Portal: portal.address,
      messageSecret: args.messageSecret,
      l2Recipient: args.l2Recipient,
      l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
      messageLeafIndex: new Fr(args.messageLeafIndex),
      messageMembershipSiblingPath: msgSiblingPathTuple,
      lowNullifierPreimage: lowNullifierMembershipWitness.leafPreimage,
      lowNullifierMembershipWitness: lowNullifierMembershipWitness.withoutPreimage(),
      l2RecipientTpkM,
      authSignature,
    },
    { logger },
  );
  logger.info(`Generated frozen-deposit-refund proof (${proof.length} bytes)`);

  return { proof, finalization };
}
