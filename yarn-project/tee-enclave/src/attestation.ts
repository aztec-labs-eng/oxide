import { Point } from '@aztec/aztec.js/fields';
import { toBufferBE } from '@aztec/foundation/bigint-buffer';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import type { EthAddress } from '@aztec/stdlib/block';

import type { BridgeContext } from '@oxide/tee/types.js';

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const NSM_ATTEST_BIN = process.env.NSM_ATTEST_BIN ?? '/usr/bin/nsm-attest';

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

export interface AttestationProvider {
  /** Returns a raw COSE_Sign1 attestation document with the given user_data baked in. */
  attest(userData: Buffer): Promise<Buffer>;
}

/**
 * Production provider: shells out to the C helper that talks /dev/nsm via ioctl and prints the
 * COSE_Sign1 document on stdout. The helper accepts the user_data hex on stdin.
 */
export class NsmAttestationProvider implements AttestationProvider {
  constructor(private readonly bin: string = NSM_ATTEST_BIN) {}

  attest(userData: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const proc = spawn(this.bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      proc.stdout.on('data', (c: Buffer) => chunks.push(c));
      proc.stderr.on('data', (c: Buffer) => errChunks.push(c));
      proc.on('error', reject);
      proc.on('close', code => {
        if (code !== 0) {
          reject(new Error(`nsm-attest exited ${code}: ${Buffer.concat(errChunks).toString('utf8')}`));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
      // The C helper reads user_data as raw bytes from stdin (not hex).
      proc.stdin.write(userData);
      proc.stdin.end();
    });
  }
}

/**
 * Dev provider used outside of an enclave (no /dev/nsm). Returns a stub COSE_Sign1-shaped buffer
 * that just embeds the user_data so off-chain tooling can still round-trip during local testing.
 * Production deployments must use NsmAttestationProvider.
 */
export class StubAttestationProvider implements AttestationProvider {
  attest(userData: Buffer): Promise<Buffer> {
    return Promise.resolve(Buffer.concat([Buffer.from('STUB-ATTEST'), userData]));
  }
}

/** Default provider: NSM if the helper exists on disk, otherwise the dev stub. */
export function defaultAttestationProvider(): AttestationProvider {
  return existsSync(NSM_ATTEST_BIN) ? new NsmAttestationProvider() : new StubAttestationProvider();
}
