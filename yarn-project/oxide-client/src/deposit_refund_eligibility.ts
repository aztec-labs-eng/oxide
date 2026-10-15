import { Fr, type GrumpkinScalar } from '@aztec-labs/aztec.js/fields';
import type { L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import type { SiblingPath } from '@aztec-labs/foundation/trees';
import type { CompleteAddress } from '@aztec-labs/stdlib/contract';
import { derivePublicKeyFromSecretKey, hashPublicKey } from '@aztec-labs/stdlib/keys';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import {
  computeDepositMessageHash,
  computeSiloedDepositMessageNullifier,
} from '@oxide/oxide-lib/deposit_message_hashing.js';
import type { PortalDomain } from '@oxide/oxide-lib/types.js';

import { type ArchiveRef, resolveFreezeArchive } from './archive_ref.js';
import type { ChainDataSource } from './chain_data_source.js';
import { PermanentError } from './errors.js';

export type DepositRefundPortal = Pick<
  OxidePortalContract,
  'getPortalDomain' | 'getFreezeArchive' | 'isRefundNullifierSpent' | 'getDepositMessageIndex'
>;

export interface DepositRefundCandidate {
  messageKey: Fr;
  messageLeafIndex: bigint;
  sharedSecretSalt: Fr;
  /** The credited amount of the `Deposit` event. */
  amount: bigint;
  /**
   * `recipientMasterNullifierHidingKey` must derive the `npk_m` hash in `publicKeys`, and `publicKeys` must hash to
   * `address`. A `CompleteAddress` does, and so does a `RefundOwner` that `deriveRefundOwnerAddress` checked.
   */
  recipient: Pick<CompleteAddress, 'address' | 'publicKeys'>;
  recipientMasterNullifierHidingKey: GrumpkinScalar;
}

/**
 * The refund path of a deposit at a frozen archive:
 * - `frozen-deposit`: the archive has the message, but not its nullifier. Use `refundFrozenDeposit`.
 * - `unprocessed-deposit`: the portal recorded the deposit, but the archive does not have its message. Use
 *   `refundUnprocessedDeposit`.
 * - `consumed`: an L2 transaction spent the deposit before the freeze. Use `refundFrozenNotes` for its unspent notes.
 * - `refunded`: the portal recorded the nullifier.
 */
export type DepositRefundKind = 'frozen-deposit' | 'unprocessed-deposit' | 'consumed' | 'refunded';

export interface DepositRefundEligibility {
  kind: DepositRefundKind;
  /** The siloed deposit nullifier: an L2 spend emits it, and a deposit refund records it in the portal. */
  nullifier: Fr;
}

export async function computeDepositRefundNullifier(
  portalDomain: PortalDomain,
  deposit: DepositRefundCandidate,
): Promise<{ messageHash: Fr; siloedNullifier: Fr }> {
  const recipient = deposit.recipient.address;
  const messageHash = await computeDepositMessageHash(portalDomain, {
    sharedSecretSalt: deposit.sharedSecretSalt,
    recipient,
    amount: deposit.amount,
    messageLeafIndex: new Fr(deposit.messageLeafIndex),
  });
  if (!messageHash.equals(deposit.messageKey)) {
    throw new PermanentError(`Deposit preimage hashes to ${messageHash}, expected message key ${deposit.messageKey}`);
  }
  const npkMHash = await hashPublicKey(await derivePublicKeyFromSecretKey(deposit.recipientMasterNullifierHidingKey));
  if (!npkMHash.equals(deposit.recipient.publicKeys.npkMHash)) {
    throw new PermanentError(`The master nullifier hiding key does not belong to recipient ${recipient}`);
  }
  const siloedNullifier = await computeSiloedDepositMessageNullifier(
    portalDomain.l2Token,
    messageHash,
    deposit.recipientMasterNullifierHidingKey,
  );
  return { messageHash, siloedNullifier };
}

/**
 * The deposit refund circuits use the same rule. With the fast inbox, a message that only an unproven block inserted
 * is at or after this index, because the frozen tip is the last proven block.
 */
export function isAbsorbedAtFrozenTip(frozenTip: BlockHeader, messageLeafIndex: bigint): boolean {
  return messageLeafIndex < BigInt(frozenTip.state.l1ToL2MessageTree.nextAvailableLeafIndex);
}

export async function getFrozenDepositMessageSiblingPath(
  chain: Pick<ChainDataSource, 'getL1ToL2MessageMembershipWitness'>,
  frozenTip: BlockHeader,
  deposit: Pick<DepositRefundCandidate, 'messageKey' | 'messageLeafIndex'>,
): Promise<SiblingPath<typeof L1_TO_L2_MSG_TREE_HEIGHT>> {
  if (!isAbsorbedAtFrozenTip(frozenTip, deposit.messageLeafIndex)) {
    throw new PermanentError(
      `The frozen tip did not absorb the deposit message at leaf index ${deposit.messageLeafIndex}, so it is not a frozen deposit`,
    );
  }
  const frozenTipHash = await frozenTip.hash();
  const witness = await chain.getL1ToL2MessageMembershipWitness(frozenTipHash, deposit.messageKey);
  if (!witness) {
    throw new PermanentError(
      `Frozen tip ${frozenTipHash} absorbed leaf index ${deposit.messageLeafIndex}, but does not have deposit message ${deposit.messageKey}`,
    );
  }
  const [leafIndex, siblingPath] = witness;
  if (leafIndex !== deposit.messageLeafIndex) {
    throw new PermanentError(
      `Deposit witness leaf index ${leafIndex} does not match deposit leaf index ${deposit.messageLeafIndex}`,
    );
  }
  return siblingPath;
}

/**
 * The portal refunds a deposit only at its freeze archive, the default `archive`. There, `frozen-deposit` and
 * `unprocessed-deposit` mean that the circuit and the portal accept the refund, apart from the authorization and the
 * enclave signature. Give `archive` to resolve it once for many deposits.
 */
export async function classifyDepositRefund(
  portal: DepositRefundPortal,
  chain: ChainDataSource,
  deposit: DepositRefundCandidate,
  archive?: ArchiveRef,
): Promise<DepositRefundEligibility> {
  const [{ checkpointEndBlockHeader: frozenTip }, portalDomain] = await Promise.all([
    archive ?? resolveFreezeArchive(portal, chain),
    portal.getPortalDomain(),
  ]);
  const { siloedNullifier: nullifier } = await computeDepositRefundNullifier(portalDomain, deposit);

  if (await portal.isRefundNullifierSpent(nullifier)) {
    return { kind: 'refunded', nullifier };
  }
  if (!isAbsorbedAtFrozenTip(frozenTip, deposit.messageLeafIndex)) {
    // `refundUnprocessedDeposit` requires this record, because the frozen archive does not have the message.
    const recordedLeafIndex = await portal.getDepositMessageIndex(deposit.messageKey);
    if (recordedLeafIndex !== deposit.messageLeafIndex) {
      throw new PermanentError(
        `The portal has no deposit message ${deposit.messageKey} at leaf index ${deposit.messageLeafIndex}`,
      );
    }
    return { kind: 'unprocessed-deposit', nullifier };
  }

  const frozenTipHash = await frozenTip.hash();
  const [, [spent]] = await Promise.all([
    getFrozenDepositMessageSiblingPath(chain, frozenTip, deposit),
    chain.findLeavesIndexes(frozenTipHash, MerkleTreeId.NULLIFIER_TREE, [nullifier]),
  ]);
  return { kind: spent === undefined ? 'frozen-deposit' : 'consumed', nullifier };
}
