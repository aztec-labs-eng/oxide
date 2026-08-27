// SIPA v2 resolution-index allocation: the mapping from a durable per-(node, day) counter to the public nonce.
// Sequential nonces would publish how many payments a name has received and let an observer walk that name's address
// set, so the counter is encrypted with FF1 (ff1.ts) under a per-day key and a per-node tweak. FF1 is a permutation,
// so the million counters of a day produce a million distinct nonces with no collision retries and no used-nonce table.
//
// This module is the crypto primitive alone. The durable counter row, its `dayKeyId` check and the day-transition
// policy belong to the resolver's store.
import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { address20, ascii, fixed, node32, u32, u256 } from './encodings.js';
import { ff1Encrypt } from './ff1.js';

/** The FF1 radix and numeral count of the nonce domain, which is exactly `[0, MAX_NONCE)`. */
export const NONCE_RADIX = 10;
export const NONCE_DIGITS = 6;

/** `K_day` is an AES-128 key, so HKDF is asked for exactly 16 bytes. */
export const DAY_KEY_BYTES = 16;

if (NONCE_RADIX ** NONCE_DIGITS !== MAX_NONCE) {
  throw new Error(`FF1 domain ${NONCE_RADIX}^${NONCE_DIGITS} does not match MAX_NONCE ${MAX_NONCE}`);
}

const HKDF_SALT_LABEL = 'SIPA-V2-NONCE-HKDF-SALT-v1';
const DAY_KEY_LABEL = 'SIPA-V2-NONCE-DAY-KEY-v1';
const DAY_KEY_ID_LABEL = 'SIPA-V2-NONCE-DAY-KEY-ID-v1';
const TWEAK_LABEL = 'SIPA-V2-NONCE-FF1-TWEAK-v1';

/** Everything the derivation binds: the deployment, the ENS record, the day and the counter. */
export type ResolutionIndexInput = {
  /** `K_nonce_master`, the resolver's 32 secret bytes. It is never used as an FF1 key directly. */
  master: Uint8Array;
  chainId: bigint;
  /** The registry address, 20 bytes in display order. */
  registry: Uint8Array;
  /** The 32 raw bytes of the ENS namehash node. */
  node: Uint8Array;
  day: number;
  /** The durable per-(node, day) counter, in `[0, MAX_NONCE)`. */
  counter: number;
};

/** Binds the day keys to one chain and one registry, so the same master key on two deployments never agrees. */
export function deploymentSalt(chainId: bigint, registry: Uint8Array): Buffer {
  return Buffer.from(sha256(Buffer.concat([ascii(HKDF_SALT_LABEL), u256(chainId), address20(registry, 'registry')])));
}

/**
 * Derives `K_day`, the FF1 key for one UTC day. Days therefore use cryptographically independent permutations even
 * though the counter domain restarts at each boundary, so nonces from two days expose no relative counter position.
 */
export function deriveDayKey(master: Uint8Array, salt: Uint8Array, day: number): Buffer {
  const info = Buffer.concat([ascii(DAY_KEY_LABEL), u32(day, 'day')]);
  return Buffer.from(
    hkdf(sha256, fixed(master, 32, 'master key'), fixed(salt, 32, 'deployment salt'), info, DAY_KEY_BYTES),
  );
}

/**
 * Identifies a day key without revealing it. The counter row stores this and rejects an allocation whose derived key
 * disagrees, which is what stops a rotated or restored master key from reusing a day's already-issued nonces.
 */
export function dayKeyId(dayKey: Uint8Array): Buffer {
  return Buffer.from(sha256(Buffer.concat([ascii(DAY_KEY_ID_LABEL), fixed(dayKey, DAY_KEY_BYTES, 'day key')])));
}

/**
 * The FF1 tweak, which separates the ENS records sharing a day key. It commits to `node` rather than to the currently
 * registered keys, so one record keeps one permutation and one counter namespace across a key change.
 */
export function nonceTweak(node: Uint8Array): Buffer {
  return Buffer.from(sha256(Buffer.concat([ascii(TWEAK_LABEL), node32(node)])));
}

/** Encrypts one counter into its nonce. Distinct counters always give distinct nonces because FF1 is a permutation. */
export function encodeNonce(dayKey: Uint8Array, tweak: Uint8Array, counter: number): number {
  if (!Number.isInteger(counter) || counter < 0 || counter >= MAX_NONCE) {
    throw new Error(`counter out of range: ${counter}`);
  }
  const numerals = ff1Encrypt(
    fixed(dayKey, DAY_KEY_BYTES, 'day key'),
    fixed(tweak, 32, 'tweak'),
    NONCE_RADIX,
    toNumerals(counter),
  );
  return fromNumerals(numerals);
}

/**
 * Runs the whole derivation for one allocation. It also returns the `dayKeyId` the counter row must match, so a caller
 * cannot check the row against a different key than the one that produced the nonce.
 */
export function resolutionNonce(input: ResolutionIndexInput): { nonce: number; dayKeyId: Buffer } {
  const salt = deploymentSalt(input.chainId, input.registry);
  const dayKey = deriveDayKey(input.master, salt, input.day);
  return {
    nonce: encodeNonce(dayKey, nonceTweak(input.node), input.counter),
    dayKeyId: dayKeyId(dayKey),
  };
}

/** `digits6(i)`: six numerals, most significant first, leading zeros kept. It is not a six-byte ASCII string. */
function toNumerals(counter: number): number[] {
  const numerals = new Array<number>(NONCE_DIGITS);
  let rest = counter;
  for (let i = NONCE_DIGITS - 1; i >= 0; i--) {
    numerals[i] = rest % NONCE_RADIX;
    rest = Math.floor(rest / NONCE_RADIX);
  }
  return numerals;
}

/** `integer(Y)`: the six output numerals read as an ordinary base-10 integer. */
function fromNumerals(numerals: readonly number[]): number {
  return numerals.reduce((value, numeral) => value * NONCE_RADIX + numeral, 0);
}
