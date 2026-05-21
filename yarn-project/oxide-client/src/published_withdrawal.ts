import { EthAddress } from '@aztec/aztec.js/addresses';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import type { BlockHash } from '@aztec/stdlib/block';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';
import type { TxHash } from '@aztec/stdlib/tx';

import { extractMetadata } from '@oxide/oxide-lib/da_extractors.js';
import type { K1NoteSignature } from '@oxide/oxide-lib/types.js';

/**
 * Tag that `publish_withdrawal` (asserted_token_contract/src/withdrawal.nr) places at the start
 * of the published log. Must match `WITHDRAWAL_PUBLISHING_TAG` there.
 */
const WITHDRAWAL_PUBLISHING_TAG = sha256ToField([Buffer.from('withdrawalPublishing')]);

/**
 * Layout of `publish_withdrawal`'s private log (emit_private_log_vec_unsafe with tag=0 places the
 * payload at fields[1..]):
 *   fields[0]: note tag (0, unused)
 *   fields[1]: WITHDRAWAL_PUBLISHING_TAG
 *   fields[2]: l1Recipient (as Field)
 *   fields[3]: amount (as Field)
 *   fields[4..8]: signature (sLo, sHi, rLo, rHi)  -- Noir `k1_verify::Signature` field order
 */
const TAG_INDEX = 1;
const L1_RECIPIENT_INDEX = 2;
const AMOUNT_INDEX = 3;
const SIGNATURE_OFFSET = 4;

export interface PublishedWithdrawal {
  l1Recipient: EthAddress;
  amount: bigint;
  signature: K1NoteSignature;
  anchorBlockHash: BlockHash;
}

/**
 * Reads the public withdrawal data emitted by `publish_withdrawal` on L2 (plus the anchor block
 * hash from the TEE metadata DA log). With this, an L1 finalizer needs only the burn tx hash.
 */
export async function fetchPublishedWithdrawal(node: AztecNode, txHash: TxHash): Promise<PublishedWithdrawal> {
  const indexedTxEffect = await node.getTxEffect(txHash);
  if (!indexedTxEffect) {
    throw new Error(`Tx effect not found for hash ${txHash}`);
  }
  const effect = indexedTxEffect.data;

  const matches = effect.privateLogs.filter(log => log.fields[TAG_INDEX].equals(WITHDRAWAL_PUBLISHING_TAG));
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one withdrawalPublishing log in tx ${txHash}, found ${matches.length}`);
  }
  const fields = matches[0].fields;

  const l1Recipient = EthAddress.fromField(fields[L1_RECIPIENT_INDEX]);
  const amount = fields[AMOUNT_INDEX].toBigInt();
  const signature: K1NoteSignature = {
    sLo: fields[SIGNATURE_OFFSET],
    sHi: fields[SIGNATURE_OFFSET + 1],
    rLo: fields[SIGNATURE_OFFSET + 2],
    rHi: fields[SIGNATURE_OFFSET + 3],
  };

  const metadata = extractMetadata(effect);

  return { l1Recipient, amount, signature, anchorBlockHash: metadata.anchorBlockHash };
}
