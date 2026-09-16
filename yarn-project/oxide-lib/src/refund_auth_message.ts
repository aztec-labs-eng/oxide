/**
 * Refund authorization messages shared by the refund circuits' hint builders and the TEE. The account owner authorizes
 * one message per refund proof, with the account's passkey or with its master fallback key (see
 * `refund_authorization.ts`).
 *
 * This module mirrors the `compute_*_refund_auth_message` functions of the three refund circuits in
 * `noir-projects`.
 */
import { padArrayEnd } from '@aztec/foundation/collection';
import { poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { Fr } from '@aztec/foundation/curves/bn254';
import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  DOM_SEP__FROZEN_DEPOSIT_AUTH,
  DOM_SEP__FROZEN_NOTES_AUTH,
  DOM_SEP__UNPROCESSED_DEPOSIT_AUTH,
  MAX_FROZEN_NOTES_PER_REFUND,
} from './oxide_constants.gen.js';

export function computeUnprocessedDepositRefundAuthMessage(
  messageHash: Fr,
  l1Recipient: EthAddress,
  processorTip: bigint,
): Promise<Fr> {
  return poseidon2HashWithSeparator(
    [messageHash, l1Recipient.toField(), new Fr(processorTip)],
    DOM_SEP__UNPROCESSED_DEPOSIT_AUTH,
  );
}

/**
 * The single message the owner signs for a whole frozen-notes refund.
 *
 * @param uniqueNoteHashes - The unique note hash of every active note, in circuit input order. At most
 * `MAX_FROZEN_NOTES_PER_REFUND` entries; the padding slots hash as zero, as in the circuit.
 * @param l1Recipient - The L1 address the refund pays out to.
 * @param processorTip - The tip the refund pays the processor.
 */
export async function computeFrozenNotesRefundAuthMessage(
  uniqueNoteHashes: Fr[],
  l1Recipient: EthAddress,
  processorTip: bigint,
): Promise<Fr> {
  const padded = padArrayEnd(
    uniqueNoteHashes,
    Fr.ZERO,
    MAX_FROZEN_NOTES_PER_REFUND,
    `Frozen-notes refund authorizes ${uniqueNoteHashes.length} notes, max ${MAX_FROZEN_NOTES_PER_REFUND}`,
  );
  return await poseidon2HashWithSeparator(
    [l1Recipient.toField(), new Fr(processorTip), ...padded],
    DOM_SEP__FROZEN_NOTES_AUTH,
  );
}

export function computeFrozenDepositRefundAuthMessage(
  messageHash: Fr,
  l1Recipient: EthAddress,
  processorTip: bigint,
): Promise<Fr> {
  return poseidon2HashWithSeparator(
    [messageHash, l1Recipient.toField(), new Fr(processorTip)],
    DOM_SEP__FROZEN_DEPOSIT_AUTH,
  );
}
