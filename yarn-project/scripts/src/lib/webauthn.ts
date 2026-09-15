import type { R1PublicKeyArg, WebAuthnAuthArg } from '@oxide/l1-contracts';

import { p256 } from '@noble/curves/nist.js';
import { createHash } from 'node:crypto';
import { type Hex, bytesToHex, hexToBytes, keccak256, toBytes } from 'viem';

/** 0x-prefixed 32-byte big-endian encoding of a scalar / curve coordinate. */
export function bytes32(value: bigint): Hex {
  return `0x${value.toString(16).padStart(64, '0')}`;
}

function sha256(data: Uint8Array): Buffer {
  return createHash('sha256').update(data).digest();
}

/**
 * Build a WebAuthn assertion over `challenge` with a software P-256 key — the same authenticatorData +
 * clientDataJSON + P-256-over-SHA-256 shape the OxideAccount's on-chain verifier checks. Stands in for
 * the passkey ceremony a browser/authenticator performs; the fixed challenge/type indices match the
 * clientDataJSON layout below.
 */
export function webAuthnSign(privateKey: bigint, challenge: Hex): WebAuthnAuthArg {
  const challengeB64 = Buffer.from(hexToBytes(challenge)).toString('base64url');
  const clientDataJSON = `{"type":"webauthn.get","challenge":"${challengeB64}"}`;
  const authenticatorData = bytesToHex(
    Buffer.concat([Buffer.from(hexToBytes(keccak256(toBytes('rpIdHash')))), Buffer.from([0x01]), Buffer.alloc(4)]),
  );
  const messageHash = sha256(
    Buffer.concat([Buffer.from(hexToBytes(authenticatorData)), sha256(Buffer.from(clientDataJSON))]),
  );
  const signature = p256.sign(messageHash, privateKey, { lowS: true });
  return {
    r: bytes32(signature.r),
    s: bytes32(signature.s),
    challengeIndex: 23n,
    typeIndex: 1n,
    authenticatorData,
    clientDataJSON,
  };
}

/** The P-256 public point (qx, qy) for an r1 private scalar — the key registered as the account's signer. */
export function privateR1KeyToPublicKey(privateKey: bigint): R1PublicKeyArg {
  const publicKey = p256.getPublicKey(privateKey, false);
  return {
    qx: bytes32(BigInt(bytesToHex(publicKey.subarray(1, 33)))),
    qy: bytes32(BigInt(bytesToHex(publicKey.subarray(33, 65)))),
  };
}
