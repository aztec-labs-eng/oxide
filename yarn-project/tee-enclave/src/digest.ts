import { Fr } from '@aztec/aztec.js/fields';
import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from '@aztec/constants';
import { Buffer32 } from '@aztec/foundation/buffer';
import { padArrayEnd } from '@aztec/foundation/collection';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { BlockHash } from '@aztec/stdlib/block';

import {
  MAX_FROZEN_NOTES_PER_REFUND,
  TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND,
  TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND,
  TEE_SIG_DOMAIN_NOTE,
  TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND,
  TEE_SIG_DOMAIN_WITHDRAWAL,
  TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED,
} from '@oxide/oxide-lib/oxide_constants.gen.js';
import { type PortalContext, TeeSignedData } from '@oxide/oxide-lib/types.js';

type OperationDigestInput = {
  anchorBlockHash: BlockHash;
  tokenAddress: AztecAddress;
  requiredNullifiers: Fr[];
  siloedNoteHashes: Fr[];
  withdrawalMessageHashes: Fr[];
};

async function buildOperationDigest(
  domain: number,
  input: OperationDigestInput & { signedCommitment: Fr },
): Promise<Fr> {
  if (input.requiredNullifiers.length > MAX_NULLIFIERS_PER_TX) {
    throw new Error(
      `Too many required nullifiers: got ${input.requiredNullifiers.length}, max ${MAX_NULLIFIERS_PER_TX}`,
    );
  }
  if (input.siloedNoteHashes.length > MAX_NOTE_HASHES_PER_TX) {
    throw new Error(`Too many siloed note hashes: got ${input.siloedNoteHashes.length}, max ${MAX_NOTE_HASHES_PER_TX}`);
  }
  if (input.withdrawalMessageHashes.length > MAX_L2_TO_L1_MSGS_PER_TX) {
    throw new Error(
      `Too many withdrawal message hashes: got ${input.withdrawalMessageHashes.length}, max ${MAX_L2_TO_L1_MSGS_PER_TX}`,
    );
  }
  const data = new TeeSignedData(
    domain,
    input.anchorBlockHash,
    input.tokenAddress,
    input.signedCommitment,
    padArrayEnd(input.requiredNullifiers, Fr.zero(), MAX_NULLIFIERS_PER_TX),
    padArrayEnd(input.siloedNoteHashes, Fr.zero(), MAX_NOTE_HASHES_PER_TX),
    padArrayEnd(input.withdrawalMessageHashes, Fr.zero(), MAX_L2_TO_L1_MSGS_PER_TX),
  );
  return await poseidon2Hash(data.toFields());
}

export function buildNoteOperationDigest(
  input: OperationDigestInput & {
    siloedNoteHash: Fr;
  },
): Promise<Fr> {
  return buildOperationDigest(TEE_SIG_DOMAIN_NOTE, { ...input, signedCommitment: input.siloedNoteHash });
}

export function buildWithdrawalOperationDigest(
  input: OperationDigestInput & {
    messageHash: Fr;
  },
): Promise<Fr> {
  return buildOperationDigest(TEE_SIG_DOMAIN_WITHDRAWAL, { ...input, signedCommitment: input.messageHash });
}

export function buildWithdrawalFinalDigest(input: {
  /** Archive root containing the first-phase operation anchor block hash. */
  archiveRoot: Fr;
  withdrawalId: Buffer32;
  /** Outbox leaf hash for this withdrawal. */
  messageHash: Fr;
}): Buffer32 {
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_WITHDRAWAL_FINALIZED),
    input.archiveRoot.toBuffer(),
    input.withdrawalId.toBuffer(),
    input.messageHash.toBuffer(),
  ]);
  return new Buffer32(sha256(preimage));
}

// Refund digest builders. Each public-input array below must match, element for element, the array
// `OxidePortal.refund{FrozenNotes,FrozenDeposit,UnprocessedDeposit}` rebuilds at finalization and the corresponding
// Noir circuit's `pub` parameter ordering.

export function buildFrozenNotesRefundFinalDigest(input: {
  portal: PortalContext;
  frozenArchiveRoot: Fr;
  amount: bigint;
  processorTip: bigint;
  l1Recipient: EthAddress;
  nullifiers: Fr[];
}): {
  publicInputs: Fr[];
  finalDigest: Buffer32;
} {
  if (input.nullifiers.length > MAX_FROZEN_NOTES_PER_REFUND) {
    throw new Error(
      `Frozen-notes public inputs: ${input.nullifiers.length} nullifiers exceeds slot count ${MAX_FROZEN_NOTES_PER_REFUND}`,
    );
  }
  const padded = input.nullifiers.concat(Array(MAX_FROZEN_NOTES_PER_REFUND - input.nullifiers.length).fill(Fr.zero()));
  const publicInputs = [
    new Fr(input.portal.l1ChainId),
    new Fr(input.portal.rollupVersion),
    input.portal.l1Portal.toField(),
    input.portal.l2Portal.toField(),
    input.frozenArchiveRoot,
    new Fr(input.amount),
    new Fr(input.processorTip),
    input.l1Recipient.toField(),
    ...padded,
  ];
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_FROZEN_NOTES_REFUND),
    ...publicInputs.map(pi => pi.toBuffer()),
  ]);
  return { publicInputs, finalDigest: new Buffer32(sha256(preimage)) };
}

export function buildFrozenDepositRefundFinalDigest(input: {
  portal: PortalContext;
  frozenArchiveRoot: Fr;
  amount: bigint;
  processorTip: bigint;
  l1Recipient: EthAddress;
  siloedNullifier: Fr;
}): {
  publicInputs: Fr[];
  finalDigest: Buffer32;
} {
  const publicInputs = [
    new Fr(input.portal.l1ChainId),
    new Fr(input.portal.rollupVersion),
    input.portal.l1Portal.toField(),
    input.frozenArchiveRoot,
    new Fr(input.amount),
    new Fr(input.processorTip),
    input.l1Recipient.toField(),
    input.siloedNullifier,
  ];
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_FROZEN_DEPOSIT_REFUND),
    ...publicInputs.map(pi => pi.toBuffer()),
  ]);
  return { publicInputs, finalDigest: new Buffer32(sha256(preimage)) };
}

export function buildUnprocessedDepositRefundFinalDigest(input: {
  portal: PortalContext;
  frozenArchiveRoot: Fr;
  amount: bigint;
  processorTip: bigint;
  l1Recipient: EthAddress;
  messageHash: Fr;
  messageLeafIndex: Fr;
  siloedNullifier: Fr;
}): {
  publicInputs: Fr[];
  finalDigest: Buffer32;
} {
  const publicInputs = [
    new Fr(input.portal.l1ChainId),
    new Fr(input.portal.rollupVersion),
    input.portal.l1Portal.toField(),
    input.frozenArchiveRoot,
    new Fr(input.amount),
    new Fr(input.processorTip),
    input.l1Recipient.toField(),
    input.messageHash,
    input.messageLeafIndex,
    input.siloedNullifier,
  ];
  const preimage = Buffer.concat([
    Buffer.of(TEE_SIG_DOMAIN_UNPROCESSED_DEPOSIT_REFUND),
    ...publicInputs.map(pi => pi.toBuffer()),
  ]);
  return { publicInputs, finalDigest: new Buffer32(sha256(preimage)) };
}
