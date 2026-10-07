import type { TxHash } from '@aztec-labs/stdlib/tx';

import { load as loadAccount } from '@oxide/deploy-lib/account_store.js';
import {
  buildPasskeyTestSpendMetadata,
  getPasskeyTestAccountData,
} from '@oxide/deploy-lib/passkey_test_account/index.js';
import type { SpendMetadata } from '@oxide/oxide-client/token_operations_collector.js';

/** Spend metadata of a note that the passkey test account of `alias` owns. */
export async function buildSpendMetadataFor(alias: string, creationTxHash: TxHash): Promise<SpendMetadata> {
  const stored = loadAccount(alias);
  return await buildPasskeyTestSpendMetadata(
    await getPasskeyTestAccountData(stored.secret, stored.salt),
    creationTxHash,
  );
}
