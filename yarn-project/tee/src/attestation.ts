// Shared attestation primitives. The `user_data` preimage layout is the protocol contract
// between the enclave (which embeds the hash in its COSE doc) and any verifier (operator scripts,
// e2e tests). Both sides recompute byte-for-byte from the same `BridgeContext`, so determinism
// matters and changes to this file must bump `ATTESTATION_USER_DATA_DOMAIN`.
import { Point } from '@aztec/aztec.js/fields';
import { toBufferBE } from '@aztec/foundation/bigint-buffer';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import type { EthAddress } from '@aztec/stdlib/block';

import type { BridgeContext } from './types.js';

/**
 * Canonical fixed-width encoding of a BridgeContext, hashed into the attestation user_data.
 * Both enclave (when fetching the attestation) and operator (when verifying it) recompute
 * this byte-for-byte, so determinism matters.
 */
export function serializeBridgeContext(ctx: BridgeContext): Buffer {
  return Buffer.concat([
    ctx.l1Portal.toBuffer(),
    toBufferBE(ctx.l1ChainId, 32),
    ctx.l2Bridge.toBuffer(),
    toBufferBE(ctx.rollupVersion, 32),
  ]);
}

/** Domain prefix on the attestation user_data preimage. Bumped if the layout ever changes. */
export const ATTESTATION_USER_DATA_DOMAIN = Buffer.from('oxide-tee/v1');

/** Raw X25519 public key length committed into user_data. */
export const ENCRYPTION_PUBKEY_BYTES = 32;

/**
 * 32-byte commitment over (signing pubkey ‖ ethAddress ‖ X25519 encryption pubkey ‖ bridgeContext)
 * packed into the attestation document's user_data slot. Both enclave and verifier recompute the
 * same byte sequence, so the NSM signature over user_data binds *all* of these to the enclave's
 * measurement (PCR0). The verifier rejects any attestation whose recomputed user_data doesn't
 * match what the document carries.
 */
export function buildAttestationUserData(
  publicKey: Point,
  ethAddress: EthAddress,
  encryptionPublicKey: Buffer,
  bridgeContext: BridgeContext,
): Buffer {
  if (encryptionPublicKey.length !== ENCRYPTION_PUBKEY_BYTES) {
    throw new Error(`expected ${ENCRYPTION_PUBKEY_BYTES}-byte X25519 pubkey, got ${encryptionPublicKey.length}`);
  }
  return sha256(
    Buffer.concat([
      ATTESTATION_USER_DATA_DOMAIN,
      publicKey.x.toBuffer(),
      publicKey.y.toBuffer(),
      ethAddress.toBuffer(),
      encryptionPublicKey,
      serializeBridgeContext(bridgeContext),
    ]),
  );
}

/**
 * Pluggable source of raw COSE_Sign1 attestation documents. The enclave runtime calls `attest()`
 * once at boot with the user_data hash; concrete implementations (NSM in production, synthetic CA
 * chain in local dev) live in their respective entry-point packages so the production EIF doesn't
 * ship the local-dev cert-chain code.
 */
export interface AttestationProvider {
  /** Returns a raw COSE_Sign1 attestation document with the given user_data baked in. */
  attest(userData: Buffer): Promise<Buffer>;
}
