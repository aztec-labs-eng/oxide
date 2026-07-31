import type { TxHash } from '@aztec/stdlib/tx';

import { load as loadAccount } from '@oxide/deploy-lib/account_store.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';
import type { SpendMetadata } from '@oxide/oxide-client/token_operations_collector.js';

export async function buildSpendMetadataFor(alias: string, creationTxHash: TxHash): Promise<SpendMetadata> {
  const stored = loadAccount(alias);
  return await buildSpendMetadata({
    secret: stored.secret,
    salt: stored.salt,
    signingKey: deriveSchnorrSigningKey(stored.secret),
    creationTxHash,
  });
}
