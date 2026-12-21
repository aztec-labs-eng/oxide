// The code is in oxide-lib-tee/src/encryption.ts. This module re-exports its copy in ./tee/, and adds the client side.
import { KEM_MLKEM1024_P384 } from '@panva/hpke-noble';

import { type EncryptionPublicKey, type SealedRequest, sealRequestWith } from './tee/encryption.js';
import type { PortalDomain } from './tee/types.js';

export * from './tee/encryption.js';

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
