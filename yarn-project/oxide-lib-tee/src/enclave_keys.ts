// Typed enclave public keys. Each enclave publishes one key for each role. Attestation `user_data`, `TeeRegistry` and
// the L1 -> L2 registration message name each key by its role and its algorithm, so one role can change its
// algorithm without a change to the others. Mirrors `TEERegistrationLib.validateKeys` in
// `l1-contracts/src/core/lib/TEERegistrationLib.sol`.
import { Buffer32 } from '@aztec-labs/foundation/buffer';

import { P256PublicKey } from './encryption.js';
import {
  ENCLAVE_KEY_ALG_HPKE_P256_SHA256_AES128GCM,
  ENCLAVE_KEY_ALG_SECP256K1_ECDSA,
  ENCLAVE_KEY_ROLE_ENCRYPTION,
  ENCLAVE_KEY_ROLE_L1_SIGNING,
  ENCLAVE_KEY_ROLE_NOTE_SIGNING,
} from './oxide_constants.gen.js';
import type { SecpPublicKey } from './types.js';

/** One enclave public key, in the encoding of its algorithm. The same shape as `ITeeRegistry.EnclaveKey`. */
export interface EnclaveKey {
  role: number;
  algorithm: number;
  key: Buffer;
}

/** The public keys of one enclave, one for each role. */
export interface EnclaveKeys {
  /** Signs the L1 withdrawal and refund finalisations that `OxidePortal` checks. */
  l1Signing: SecpPublicKey;
  /** Signs the notes and withdrawals that the token contract and the enclave check on L2. */
  noteSigning: SecpPublicKey;
  /** Opens the HPKE requests that clients seal to the enclave. */
  encryption: P256PublicKey;
}

const SECP256K1_KEY_BYTES = 64;
const P256_KEY_BYTES = 64;

/** Encode the keys as the list that `user_data` and `TeeRegistry.registerTee` take, in role order. */
export function encodeEnclaveKeys(keys: EnclaveKeys): EnclaveKey[] {
  return [
    {
      role: ENCLAVE_KEY_ROLE_L1_SIGNING,
      algorithm: ENCLAVE_KEY_ALG_SECP256K1_ECDSA,
      key: secpKeyBytes(keys.l1Signing),
    },
    {
      role: ENCLAVE_KEY_ROLE_NOTE_SIGNING,
      algorithm: ENCLAVE_KEY_ALG_SECP256K1_ECDSA,
      key: secpKeyBytes(keys.noteSigning),
    },
    {
      role: ENCLAVE_KEY_ROLE_ENCRYPTION,
      algorithm: ENCLAVE_KEY_ALG_HPKE_P256_SHA256_AES128GCM,
      key: Buffer.concat([keys.encryption.x.toBuffer(), keys.encryption.y.toBuffer()]),
    },
  ];
}

/**
 * Decode a key list. Throws unless the list has one key for each role, in role order, with an algorithm that this
 * code supports for that role and a key of the right length.
 */
export function decodeEnclaveKeys(list: readonly EnclaveKey[]): EnclaveKeys {
  const roles = [ENCLAVE_KEY_ROLE_L1_SIGNING, ENCLAVE_KEY_ROLE_NOTE_SIGNING, ENCLAVE_KEY_ROLE_ENCRYPTION];
  if (list.length !== roles.length || list.some((k, i) => k.role !== roles[i])) {
    throw new Error(`expected one enclave key for each of roles ${roles.join(', ')}, in order`);
  }
  const [l1Signing, noteSigning, encryption] = list;
  return {
    l1Signing: decodeSecpKey(l1Signing),
    noteSigning: decodeSecpKey(noteSigning),
    encryption: decodeP256Key(encryption),
  };
}

/** Whether two key lists hold the same keys, in the same order. */
export function sameEnclaveKeys(a: readonly EnclaveKey[], b: readonly EnclaveKey[]): boolean {
  return (
    a.length === b.length &&
    a.every((k, i) => k.role === b[i].role && k.algorithm === b[i].algorithm && k.key.equals(b[i].key))
  );
}

function secpKeyBytes(key: SecpPublicKey): Buffer {
  return Buffer.concat([key.x.toBuffer(), key.y.toBuffer()]);
}

function decodeSecpKey(key: EnclaveKey): SecpPublicKey {
  assertKey(key, ENCLAVE_KEY_ALG_SECP256K1_ECDSA, SECP256K1_KEY_BYTES);
  return { x: Buffer32.fromBuffer(key.key.subarray(0, 32)), y: Buffer32.fromBuffer(key.key.subarray(32, 64)) };
}

function decodeP256Key(key: EnclaveKey): P256PublicKey {
  assertKey(key, ENCLAVE_KEY_ALG_HPKE_P256_SHA256_AES128GCM, P256_KEY_BYTES);
  return P256PublicKey.fromCoordinates({
    x: Buffer32.fromBuffer(key.key.subarray(0, 32)),
    y: Buffer32.fromBuffer(key.key.subarray(32, 64)),
  });
}

function assertKey(key: EnclaveKey, algorithm: number, length: number) {
  if (key.algorithm !== algorithm) {
    throw new Error(`enclave key role ${key.role}: unsupported algorithm ${key.algorithm}`);
  }
  if (key.key.length !== length) {
    throw new Error(`enclave key role ${key.role}: expected ${length} bytes, got ${key.key.length}`);
  }
}
