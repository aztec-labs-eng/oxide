// Typed enclave public keys. Each enclave publishes one key for each role. Attestation `user_data`, `TeeRegistry` and
// the L1 -> L2 registration message name each key by its role and its algorithm, so one role can change its
// algorithm without a change to the others. Mirrors `TEERegistrationLib.validateKeys` in
// `l1-contracts/src/core/lib/TEERegistrationLib.sol`.
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { keccak256 } from '@aztec-labs/foundation/crypto/keccak';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { P256PublicKey } from './encryption.js';
import {
  ENCLAVE_KEY_ALG_HPKE_P256_SHA256_AES128GCM,
  ENCLAVE_KEY_ALG_SECP256K1_ECDSA,
  ENCLAVE_KEY_ROLE_ENCRYPTION,
  ENCLAVE_KEY_ROLE_L1_SIGNING,
  ENCLAVE_KEY_ROLE_NOTE_SIGNING,
} from './oxide_constants.gen.js';
import type { SecpPublicKey } from './types.js';

/**
 * LMS_SHA256_M24_H20 with LMOTS_SHA256_N24_W4 (RFC 9858). The key is the 48-byte LMS public key
 * `u32 type || u32 otstype || I || T[1]`. Mirrors `TEERegistrationLib.ENCLAVE_KEY_ALG_LMS_SHA256_M24_H20_W4`.
 */
export const ENCLAVE_KEY_ALG_LMS_SHA256_M24_H20_W4 = 6;

/** One enclave public key, in the encoding of its algorithm. The same shape as `ITeeRegistry.EnclaveKey`. */
export interface EnclaveKey {
  role: number;
  algorithm: number;
  key: Buffer;
}

/** The public keys of one enclave, one for each role. */
export interface EnclaveKeys {
  /** The LMS public key that signs the L1 withdrawal and refund finalisations that `OxidePortal` checks. */
  l1Signing: Buffer;
  /** Signs the notes and withdrawals that the token contract and the enclave check on L2. */
  noteSigning: SecpPublicKey;
  /** Opens the HPKE requests that clients seal to the enclave. */
  encryption: P256PublicKey;
}

const SECP256K1_KEY_BYTES = 64;
const LMS_KEY_BYTES = 48;
const P256_KEY_BYTES = 64;

/** Encode the keys as the list that `user_data` and `TeeRegistry.registerTee` take, in role order. */
export function encodeEnclaveKeys(keys: EnclaveKeys): EnclaveKey[] {
  return [
    {
      role: ENCLAVE_KEY_ROLE_L1_SIGNING,
      algorithm: ENCLAVE_KEY_ALG_LMS_SHA256_M24_H20_W4,
      key: Buffer.from(keys.l1Signing),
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
    l1Signing: decodeLmsKey(l1Signing),
    noteSigning: decodeSecpKey(noteSigning),
    encryption: decodeP256Key(encryption),
  };
}

/**
 * The enclave's L1 address: the last 20 bytes of keccak256 of its L1 signing key. `TeeRegistry` keys the enclave by
 * this address (`TEERegistrationLib.teeId`). It is only an index: `OxidePortal` also checks the whole registered key.
 */
export function ethAddressFromL1SigningKey(key: Uint8Array): EthAddress {
  return new EthAddress(keccak256(Buffer.from(key)).subarray(12));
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

function decodeLmsKey(key: EnclaveKey): Buffer {
  assertKey(key, ENCLAVE_KEY_ALG_LMS_SHA256_M24_H20_W4, LMS_KEY_BYTES);
  return Buffer.from(key.key);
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
