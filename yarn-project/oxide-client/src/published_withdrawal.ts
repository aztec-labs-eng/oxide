import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { MAX_L2_TO_L1_MSGS_PER_TX } from '@aztec/constants';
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
 *   fields[4]: randomness (Field) — the contract-derived per-withdrawal nonce folded into the
 *              withdraw content hash so two same-(recipient, amount) withdrawals in one tx produce
 *              distinct message hashes.
 *   fields[5..9]: signature (sLo, sHi, rLo, rHi)  -- Noir `k1_verify::Signature` field order
 */
const TAG_INDEX = 1;
const L1_RECIPIENT_INDEX = 2;
const AMOUNT_INDEX = 3;
const RANDOMNESS_INDEX = 4;
const SIGNATURE_OFFSET = 5;

export interface PublishedWithdrawal {
  l1Recipient: EthAddress;
  amount: bigint;
  randomness: Fr;
  signature: K1NoteSignature;
}

/**
 * Reads the per-withdrawal data emitted by `publish_withdrawal` on L2 (plus the anchor block hash from
 * the TEE metadata DA log). With this, an L1 finalizer needs only the burn tx hash to recover the
 * `(l1Recipient, amount, randomness, signature)` it needs for `TEEPortal.withdraw`. The result is
 * indexed in contract-walk order; callers pick the withdrawal they want to finalize.
 */
export async function fetchPublishedWithdrawals(
  node: AztecNode,
  txHash: TxHash,
): Promise<{ withdrawals: PublishedWithdrawal[]; anchorBlockHash: BlockHash }> {
  const indexedTxEffect = await node.getTxEffect(txHash);
  if (!indexedTxEffect) {
    throw new Error(`Tx effect not found for hash ${txHash}`);
  }
  const effect = indexedTxEffect.data;

  const matches = effect.privateLogs.filter(log => log.fields[TAG_INDEX].equals(WITHDRAWAL_PUBLISHING_TAG));
  if (matches.length > MAX_L2_TO_L1_MSGS_PER_TX) {
    throw new Error(
      `Found ${matches.length} withdrawalPublishing logs in tx ${txHash}; max ${MAX_L2_TO_L1_MSGS_PER_TX}`,
    );
  }

  const withdrawals = matches.map(log => {
    const fields = log.fields;
    return {
      l1Recipient: EthAddress.fromField(fields[L1_RECIPIENT_INDEX]),
      amount: fields[AMOUNT_INDEX].toBigInt(),
      randomness: fields[RANDOMNESS_INDEX],
      signature: {
        sLo: fields[SIGNATURE_OFFSET],
        sHi: fields[SIGNATURE_OFFSET + 1],
        rLo: fields[SIGNATURE_OFFSET + 2],
        rHi: fields[SIGNATURE_OFFSET + 3],
      },
    };
  });

  const metadata = extractMetadata(effect);

  return { withdrawals, anchorBlockHash: metadata.anchorBlockHash };
}
