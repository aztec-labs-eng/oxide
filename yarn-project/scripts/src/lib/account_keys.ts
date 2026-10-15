import type { Fr } from '@aztec-labs/aztec.js/fields';

import { secp256k1 } from '@noble/curves/secp256k1';
import { type Hex, type PrivateKeyAccount, bytesToHex, concat, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

/** 0x-prefixed 32-byte big-endian encoding of a scalar. */
function bytes32(value: bigint): Hex {
  return `0x${value.toString(16).padStart(64, '0')}`;
}

/**
 * Deterministic, domain-separated scalar from an account's master secret. Same secret + label always
 * yields the same key, so the derived keys are reproducible from the account JSON across runs.
 */
function deriveScalar(masterSecret: Fr, label: string, order: bigint): bigint {
  const scalar = BigInt(keccak256(concat([masterSecret.toString() as Hex, bytesToHex(toBytes(label))]))) % order;
  return scalar === 0n ? 1n : scalar;
}

/** The secp256k1 bootstrap key that signs the account's UserOps until the first r1 key is registered. */
export function deriveBootstrapKey(masterSecret: Fr): PrivateKeyAccount {
  return privateKeyToAccount(bytes32(deriveScalar(masterSecret, 'oxide:l1-bootstrap', secp256k1.CURVE.n)));
}
