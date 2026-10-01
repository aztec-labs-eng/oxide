import {
  decodeTxStartMarker,
  encodePrivateLogsBlobFields,
  encodePublicDataWritesBlobFields,
  encodeTxStartMarker,
} from '@aztec-labs/blob-lib/encoding';
import { DomainSeparator, PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec-labs/constants';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { PrivateLog } from '@aztec-labs/stdlib/logs';
import { type TxEffect, TxHash, computeTxEffectsTreeLeaf } from '@aztec-labs/stdlib/tx';

import type { TxEffectHintData } from './types.js';

/** The slice of a tx effect the enclave reads. The other categories reach it only as category hashes. */
export type TeeTxEffect = Pick<TxEffect, 'txHash' | 'noteHashes' | 'nullifiers' | 'l2ToL1Msgs' | 'privateLogs'>;

/** Mirror of the stdlib category hash: 0 for an empty category, else Poseidon2 over the category preimage. */
export function computeTxEffectCategoryHash(preimage: Fr[]): Promise<Fr> {
  return preimage.length === 0
    ? Promise.resolve(Fr.ZERO)
    : poseidon2HashWithSeparator(preimage, DomainSeparator.TX_EFFECT_CATEGORY_HASH);
}

/** Splits a tx effect into the hint form: the clear categories as fields, the other three as category hashes. */
export async function toTxEffectHintData(effect: TxEffect): Promise<TxEffectHintData> {
  const blob = effect.toTxBlobData();
  // The class log category commits to the kernel log hash, not to the blob slice.
  const contractClassLogPreimage = (
    await Promise.all(effect.contractClassLogs.map(async log => [log.contractAddress.toField(), await log.hash()]))
  ).flat();
  const [publicDataWritesHash, publicLogsHash, contractClassLogHash] = await Promise.all([
    computeTxEffectCategoryHash(encodePublicDataWritesBlobFields(blob.publicDataWrites)),
    computeTxEffectCategoryHash(blob.publicLogs),
    computeTxEffectCategoryHash(contractClassLogPreimage),
  ]);
  return {
    txStartMarker: encodeTxStartMarker(blob.txStartMarker),
    txHash: blob.txHash,
    transactionFee: blob.transactionFee,
    noteHashes: blob.noteHashes,
    nullifiers: blob.nullifiers,
    l2ToL1Msgs: blob.l2ToL1Msgs,
    privateLogs: blob.privateLogs,
    publicDataWritesHash,
    publicLogsHash,
    contractClassLogHash,
  };
}

/** Decodes the clear categories of a hint into the effect view the enclave reads. Every count must match the marker. */
export function decodeTxEffectHint(data: TxEffectHintData): TeeTxEffect {
  const marker = decodeTxStartMarker(data.txStartMarker);
  const requireCount = (name: string, sent: number, declared: number) => {
    if (sent !== declared) {
      throw new Error(`${name}: ${sent} sent, tx start marker declares ${declared}`);
    }
  };
  requireCount('noteHashes', data.noteHashes.length, marker.numNoteHashes);
  requireCount('nullifiers', data.nullifiers.length, marker.numNullifiers);
  requireCount('l2ToL1Msgs', data.l2ToL1Msgs.length, marker.numL2ToL1Msgs);
  requireCount('privateLogs', data.privateLogs.length, marker.numPrivateLogs);
  const privateLogsLength = data.privateLogs.reduce((acc, log) => acc + log.length, 0);
  requireCount('privateLogs fields', privateLogsLength, marker.privateLogsLength);
  for (const log of data.privateLogs) {
    if (log.length > PRIVATE_LOG_SIZE_IN_FIELDS) {
      throw new Error(`private log has ${log.length} fields, maximum is ${PRIVATE_LOG_SIZE_IN_FIELDS}`);
    }
  }
  return {
    txHash: TxHash.fromField(data.txHash),
    noteHashes: data.noteHashes,
    nullifiers: data.nullifiers,
    l2ToL1Msgs: data.l2ToL1Msgs,
    privateLogs: data.privateLogs.map(fields => PrivateLog.fromBlobFields(fields.length, fields)),
  };
}

/** The tx effects tree leaf of a hint. Mirrors `TxEffect.computeTxEffectCategoriesHash` with three opaque hashes. */
export async function computeTxEffectLeafFromHint(data: TxEffectHintData): Promise<Fr> {
  const [noteHashes, nullifiers, l2ToL1Msgs, privateLogs] = await Promise.all([
    computeTxEffectCategoryHash(data.noteHashes),
    computeTxEffectCategoryHash(data.nullifiers),
    computeTxEffectCategoryHash(data.l2ToL1Msgs),
    computeTxEffectCategoryHash(encodePrivateLogsBlobFields(data.privateLogs)),
  ]);
  const categoriesHash = await poseidon2HashWithSeparator(
    [
      data.txStartMarker,
      data.transactionFee,
      noteHashes,
      nullifiers,
      l2ToL1Msgs,
      data.publicDataWritesHash,
      privateLogs,
      data.publicLogsHash,
      data.contractClassLogHash,
    ],
    DomainSeparator.TX_EFFECT_CATEGORIES_HASH,
  );
  return computeTxEffectsTreeLeaf(TxHash.fromField(data.txHash), categoriesHash);
}
