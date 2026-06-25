import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { MAX_L2_TO_L1_MSGS_PER_TX } from '@aztec/constants';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { FieldReader } from '@aztec/foundation/serialize';
import type { BlockHash } from '@aztec/stdlib/block';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';
import type { TxEffect, TxHash } from '@aztec/stdlib/tx';

import { extractMetadata } from '@oxide/oxide-lib/da_extractors.js';
import type { K1NoteSignature } from '@oxide/oxide-lib/types.js';

/**
 * Tag that `publish_withdrawal` (asserted_token_contract/src/withdrawal.nr) places at the start
 * of the published log. Must match `WITHDRAWAL_PUBLISHING_TAG` there.
 */
const WITHDRAWAL_PUBLISHING_TAG = sha256ToField([Buffer.from('withdrawalPublishing')]);

const TAG_INDEX = 1;

export interface PublishedWithdrawal {
  l1Recipient: EthAddress;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  randomness: Fr;
  signature: K1NoteSignature;
}

export function extractWithdrawalMessages(effect: TxEffect): PublishedWithdrawal[] {
  const matches = effect.privateLogs.filter(log => log.fields[TAG_INDEX].equals(WITHDRAWAL_PUBLISHING_TAG));
  return matches.map(log => {
    const reader = new FieldReader(log.fields);
    // Skip the tag to read the rest of the log.
    reader.skip(TAG_INDEX + 1);
    return {
      l1Recipient: reader.readObject(EthAddress),
      amount: reader.readField().toBigInt(),
      processorTip: reader.readField().toBigInt(),
      proverTip: reader.readField().toBigInt(),
      randomness: reader.readField(),
      signature: {
        sLo: reader.readField(),
        sHi: reader.readField(),
        rLo: reader.readField(),
        rHi: reader.readField(),
      },
    };
  });
}

/**
 * Reads the per-withdrawal data emitted by `publish_withdrawal` on L2 (plus the anchor block hash from
 * the TEE metadata DA log). With this, an L1 finalizer needs only the burn tx hash to recover the
 * `(l1Recipient, amount, processorTip, proverTip, randomness, signature)` it needs for
 * `TEEPortal.withdraw`. The result is indexed in contract-walk order; callers pick the withdrawal
 * they want to finalize.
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

  const withdrawals = extractWithdrawalMessages(effect);
  if (withdrawals.length > MAX_L2_TO_L1_MSGS_PER_TX) {
    throw new Error(
      `Found ${withdrawals.length} withdrawalPublishing logs in tx ${txHash}; max ${MAX_L2_TO_L1_MSGS_PER_TX}`,
    );
  }

  const metadata = extractMetadata(effect);

  return { withdrawals, anchorBlockHash: metadata.anchorBlockHash };
}
