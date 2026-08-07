import { Fr } from '@aztec/aztec.js/fields';
import { Buffer32 } from '@aztec/foundation/buffer';

import type { K1NoteSignature, SecpPublicKey } from '@oxide/oxide-lib/types.js';

import { describe, expect, it } from '@jest/globals';
import { secp256k1 } from '@noble/curves/secp256k1';

import { verifyK1NoteSignature } from './withdrawal_verification.js';

// Pack an r/s bigint into the Fr-pair shape the token contract reads (hi = high 128 bits, lo = low 128 bits;
// each Fr stores its half in the low bytes of its buffer). Mirrors the inverse of `joinHalves`.
function toK1Halves(value: bigint): { hi: Fr; lo: Fr } {
  const mask128 = (1n << 128n) - 1n;
  return { hi: new Fr(value >> 128n), lo: new Fr(value & mask128) };
}

function toK1NoteSignature(sig: { r: bigint; s: bigint }): K1NoteSignature {
  const { hi: rHi, lo: rLo } = toK1Halves(sig.r);
  const { hi: sHi, lo: sLo } = toK1Halves(sig.s);
  return { rHi, rLo, sHi, sLo };
}

function toSecpPublicKey(pubUncompressed: Uint8Array): SecpPublicKey {
  // 0x04 || X(32) || Y(32).
  return {
    x: Buffer32.fromBuffer(Buffer.from(pubUncompressed.subarray(1, 33))),
    y: Buffer32.fromBuffer(Buffer.from(pubUncompressed.subarray(33, 65))),
  };
}

describe('verifyK1NoteSignature', () => {
  // Deterministic test key; verification is stateless so the specific value doesn't matter beyond being valid.
  const privateKey = Buffer32.fromString('0x' + '11'.repeat(32));
  const publicKey = toSecpPublicKey(secp256k1.getPublicKey(privateKey.buffer, false));

  it('accepts a valid signature over a 32-byte digest', () => {
    const digest = Fr.random();
    const sig = secp256k1.sign(digest.toBuffer(), privateKey.buffer);
    expect(verifyK1NoteSignature(toK1NoteSignature(sig), digest, publicKey)).toBe(true);
  });

  it('rejects a signature over a different digest', () => {
    const sig = secp256k1.sign(Fr.random().toBuffer(), privateKey.buffer);
    expect(verifyK1NoteSignature(toK1NoteSignature(sig), Fr.random(), publicKey)).toBe(false);
  });

  it('rejects a zeroed signature (the audit poison shape)', () => {
    const zero: K1NoteSignature = { rHi: Fr.ZERO, rLo: Fr.ZERO, sHi: Fr.ZERO, sLo: Fr.ZERO };
    expect(verifyK1NoteSignature(zero, Fr.random(), publicKey)).toBe(false);
  });

  it('rejects a valid signature verified under a different pubkey', () => {
    const digest = Fr.random();
    const sig = secp256k1.sign(digest.toBuffer(), privateKey.buffer);
    const otherPub = toSecpPublicKey(secp256k1.getPublicKey(Buffer32.random().buffer, false));
    expect(verifyK1NoteSignature(toK1NoteSignature(sig), digest, otherPub)).toBe(false);
  });
});

// verifySignerApprovalWitness is a thin wrapper over `computeSignerApprovalLeafSlot` and
// `verifyPublicDataMembership`, both of which have their own coverage in `@oxide/oxide-lib`. It's also
// exercised end-to-end through the enclave's own signer path, which mirrors the same checks.
