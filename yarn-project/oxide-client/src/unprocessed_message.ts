// Unprocessed-deposit-exit client helpers: for an L1->L2 deposit whose message hit the L1 inbox
// but was never absorbed into a proven L2 block before the portal froze (the "frozen rollup
// inbox lag" edge case, GK-593), build the TEE-signed finalisation + real Noir proof and submit
// `TEEPortal.withdrawUnprocessedMessage` to refund the locked ERC20 on L1.
//
// The L1 portal's two-layer check (inbox membership + Noir boundary against the freeze-archive
// tip's `next_available_leaf_index`) needs both an L1 inbox sibling path and a Noir witness; the
// helper builds both and bundles them.
import { AztecAddress, CompleteAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { ARCHIVE_HEIGHT } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';

import { generateUnprocessedMessageEscapeDoorProof } from '@oxide/escape-door-proof/index.js';
import type { TEEPortalContract } from '@oxide/l1-contracts';
import type { TeeSigner, UnprocessedMessageEscapeDoorFinalizationOutput } from '@oxide/oxide-lib/types.js';

import type { ArchiveRef } from './archive_ref.js';
import { signUnprocessedMessageExitAuth } from './escape_door_signature.js';

const logger = createLogger('oxide-client:unprocessed_message');

/**
 * Build the TEE-signed `finalization` and the real unprocessed-message-exit Noir proof against
 * `archive` (the freeze archive). Pure client-side - no L1 calls. Pair with
 * `portal.withdrawUnprocessedMessage(...)` (or `l1Ops.withdrawUnprocessedMessage`) to submit.
 *
 * The caller supplies the original deposit's `(messageSecret, l2Recipient, amount,
 * messageLeafIndex)` plus the `l2Recipient`'s address preimage and master tagging secret key for
 * the second-factor signature; the helper anchors at the archive's tip block, computes the
 * message hash, builds the TEE attestation, signs the auth message under `tsk_m`, and runs the
 * Noir prover.
 */
export async function buildUnprocessedMessageEscapeDoorProof(
  portal: TEEPortalContract,
  args: {
    node: AztecNode;
    signer: TeeSigner;
    /** L2 token contract address. Bound into the deposit's L1->L2 message hash. */
    l2Token: AztecAddress;
    /** Pinned freeze archive the proof + signature verify against. */
    archive: ArchiveRef;
    /** L1 address that will be refunded. */
    l1Recipient: EthAddress;
    /** Original deposit's locked amount. Must equal what the L1 portal escrowed. */
    amount: bigint;
    /** Stealth secret the depositor passed at deposit time. */
    messageSecret: Fr;
    /** L2 recipient bound into the deposit's stealth recipient hash. */
    l2Recipient: AztecAddress;
    /**
     * `l2Recipient`'s full address preimage. The circuit asserts
     * `compute(publicKeys, partialAddress) == l2Recipient`. Must match `l2Recipient`.
     */
    l2RecipientAddressPreimage: CompleteAddress;
    /**
     * `l2Recipient`'s master tagging secret key (`tsk_m`). Used to produce the second-factor
     * Schnorr signature the circuit verifies under `tpk_m`.
     */
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    /** `leafIndex` from the deposit's `Deposit` event. */
    messageLeafIndex: bigint;
  },
): Promise<{ proof: Buffer; finalization: UnprocessedMessageEscapeDoorFinalizationOutput }> {
  if (!args.l2RecipientAddressPreimage.address.equals(args.l2Recipient)) {
    throw new Error(
      `l2RecipientAddressPreimage.address ${args.l2RecipientAddressPreimage.address} does not match l2Recipient ${args.l2Recipient}`,
    );
  }

  const anchorBlock = args.archive.checkpointEndBlock;
  const anchorBlockHash = await anchorBlock.hash();

  logger.info(
    `Building unprocessed-message-exit witness for deposit leafIndex=${args.messageLeafIndex}, amount=${args.amount} against freeze archive ${args.archive.root}`,
  );

  // Anchor block must be the rightmost leaf of the freeze archive. The witness-reference block
  // (whose `lastArchive.root == archive.root`) carries that witness; the Noir circuit additionally
  // proves the anchor is the tip via the shared-sibling-path trick.
  const archiveAnchorBlockHash = await args.archive.witnessReferenceBlock.hash();
  const anchorBlockHashMembershipWitness = await args.node.getBlockHashMembershipWitness(
    archiveAnchorBlockHash,
    anchorBlockHash,
  );
  if (!anchorBlockHashMembershipWitness) {
    throw new Error(`Anchor block ${anchorBlockHash} is not in archive ${args.archive.root}`);
  }

  // TEE attestation. The signer rebinds {l1Portal, l2Bridge, chainId, rollupVersion} from its
  // bound bridge context, recomputes message_hash, and re-checks the boundary condition. `l1Portal`
  // also rides in the public-input vector the signer signs, so the L1 portal pins it to
  // `address(this)` at withdrawal time.
  const finalization = await args.signer.signUnprocessedMessageEscapeDoorFinalization({
    archiveRoot: args.archive.root,
    amount: args.amount,
    l1Recipient: args.l1Recipient,
    sharedSecret: args.messageSecret,
    l2Recipient: args.l2Recipient,
    messageLeafIndex: new Fr(args.messageLeafIndex),
    anchorBlockHeader: anchorBlock.header,
    anchorBlockHashMembershipWitness,
  });

  // Second-authorization-factor signature under the L2 recipient's `tpk_m`. The Noir circuit
  // recomputes the same `messageHash` and the same `auth_message`, then verifies this signature.
  // Without `tsk_m`, knowledge of the deposit transcript alone is not sufficient to mint a refund
  // proof.
  const signature = await signUnprocessedMessageExitAuth(
    args.l2RecipientMasterTaggingSecretKey,
    args.l2RecipientAddressPreimage.publicKeys.masterTaggingPublicKey,
    finalization.messageHash,
    args.l1Recipient,
  );

  // Noir proof over the same witness set.
  logger.info(`Generating real unprocessed-message-exit Noir proof`);
  const proof = await generateUnprocessedMessageEscapeDoorProof(
    {
      chainId: portal.getChainId(),
      rollupVersion: await portal.getRollupVersion(),
      l2Token: args.l2Token,
      frozenArchiveRoot: args.archive.root,
      amount: args.amount,
      l1Recipient: args.l1Recipient,
      messageHash: finalization.messageHash,
      messageLeafIndex: new Fr(args.messageLeafIndex),
      blockHeader: anchorBlock.header,
      blockHeaderArchiveSiblingPath: anchorBlockHashMembershipWitness.siblingPath as Tuple<Fr, typeof ARCHIVE_HEIGHT>,
      l1Portal: portal.address,
      messageSecret: args.messageSecret,
      l2Recipient: args.l2Recipient,
      l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
      signature,
    },
    { logger },
  );
  logger.info(`Generated unprocessed-message-exit proof (${proof.length} bytes)`);

  return { proof, finalization };
}
