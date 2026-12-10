// Moved to @oxide/oxide-lib-tee. Re-exported here so existing imports keep working.
import { type EncryptionPublicKey, type SealedRequest, sealRequestWith } from '@oxide/oxide-lib-tee/encryption.js';
import type { PortalDomain } from '@oxide/oxide-lib-tee/types.js';

import { KEM_MLKEM1024_P384 } from '@panva/hpke-noble';

export * from '@oxide/oxide-lib-tee/encryption.js';

/**
 * Client side: seal a request to the enclave with the `@noble/post-quantum` MLKEM1024-P384, which runs in every
 * browser. It handles only the per-request ephemeral secrets.
 */
export function sealRequest(
  recipientPublicKey: EncryptionPublicKey,
  plaintext: Buffer,
  domain?: PortalDomain,
): Promise<SealedRequest> {
  return sealRequestWith(KEM_MLKEM1024_P384, recipientPublicKey, plaintext, domain);
}
