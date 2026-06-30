import type { Fr } from '@aztec/aztec.js/fields';

import type { K1PointArg, R1KeyArg } from '@oxide/l1-contracts';
import { secp256k1 as libsecp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { p256 } from '@noble/curves/p256';
import { secp256k1 } from '@noble/curves/secp256k1';
import { type Hex, type PrivateKeyAccount, bytesToHex, concat, hexToBytes, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { bytes32, p256R1Key } from './webauthn.js';

/**
 * Deterministic, domain-separated scalar from an account's master secret. Same secret + label always
 * yields the same key, so the derived keys (bootstrap / webauthn / stealth) are reproducible from the
 * account JSON across runs.
 */
function deriveScalar(masterSecret: Fr, label: string, order: bigint): bigint {
  const scalar = BigInt(keccak256(concat([masterSecret.toString() as Hex, bytesToHex(toBytes(label))]))) % order;
  return scalar === 0n ? 1n : scalar;
}

/** The secp256k1 bootstrap key that owns the L1 account before the r1 handover and signs the upgrade. */
export function deriveBootstrapKey(masterSecret: Fr): PrivateKeyAccount {
  return privateKeyToAccount(bytes32(deriveScalar(masterSecret, 'oxide:l1-bootstrap', secp256k1.CURVE.n)));
}

/** The P-256 WebAuthn key the account is upgraded to; the scalar is stored to sign later UserOps. */
export function deriveR1Key(masterSecret: Fr): { scalar: bigint; key: R1KeyArg } {
  const scalar = deriveScalar(masterSecret, 'oxide:webauthn-r1', p256.CURVE.n);
  return { scalar, key: p256R1Key(scalar) };
}

/** The secp256k1 stealth key recorded in the Registry; the resolver derives the user's SIPAs from its point. */
export function deriveStealthKey(masterSecret: Fr): { scalar: bigint; publicKey: K1PointArg } {
  const scalar = deriveScalar(masterSecret, 'oxide:user-stealth', secp256k1.CURVE.n);
  const point = Secp256k1Point.fromSec1(libsecp256k1.publicKeyCreate(hexToBytes(bytes32(scalar)), false));
  return { scalar, publicKey: point.toCoordinates() };
}
