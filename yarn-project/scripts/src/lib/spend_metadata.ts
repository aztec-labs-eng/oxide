import { deriveSigningKey } from '@aztec/stdlib/keys';
import type { TxHash } from '@aztec/stdlib/tx';

import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';
import type { SpendMetadata } from '@oxide/oxide-client/token_operations_collector.js';

import { load as loadAccount } from './account_store.js';

export async function buildSpendMetadataFor(alias: string, creationTxHash: TxHash): Promise<SpendMetadata> {
  const stored = loadAccount(alias);
  return await buildSpendMetadata({
    secret: stored.secret,
    salt: stored.salt,
    signingKey: deriveSigningKey(stored.secret),
    creationTxHash,
  });
}
