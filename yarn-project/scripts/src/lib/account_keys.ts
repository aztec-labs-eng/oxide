import type { Fr } from '@aztec-labs/aztec.js/fields';

import type { R1PublicKeyArg } from '@oxide/l1-contracts';

import { p256 } from '@noble/curves/nist';
import { secp256k1 } from '@noble/curves/secp256k1';
import { type Hex, type PrivateKeyAccount, bytesToHex, concat, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { bytes32, privateR1KeyToPublicKey } from './webauthn.js';

/**
 * Deterministic, domain-separated scalar from an account's master secret. Same secret + label always
 * yields the same key, so the derived keys (bootstrap / webauthn / registry) are reproducible from the
 * account JSON across runs.
 */
function deriveScalar(masterSecret: Fr, label: string, order: bigint): bigint {
  const scalar = BigInt(keccak256(concat([masterSecret.toString() as Hex, bytesToHex(toBytes(label))]))) % order;
  return scalar === 0n ? 1n : scalar;
}

/** The secp256k1 bootstrap key that signs the account's UserOps until the first r1 key is registered. */
export function deriveBootstrapKey(masterSecret: Fr): PrivateKeyAccount {
  return privateKeyToAccount(bytes32(deriveScalar(masterSecret, 'oxide:l1-bootstrap', secp256k1.CURVE.n)));
}

/** The P-256 WebAuthn key registered as the account's r1 signer; the scalar is stored to sign later UserOps. */
export function deriveR1Key(masterSecret: Fr): { scalar: bigint; key: R1PublicKeyArg } {
  const scalar = deriveScalar(masterSecret, 'oxide:webauthn-r1', p256.CURVE.n);
  return { scalar, key: privateR1KeyToPublicKey(scalar) };
}
