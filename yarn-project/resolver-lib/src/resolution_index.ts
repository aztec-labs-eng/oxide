// SIPA v2 resolution-index allocation
// This module maps [0, MAX_NONCE) <-> [0, MAX_NONCE)
// he resolver uses it to turn a local counter into a public nonce.
// Then proof then uses that nonce.
import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { address20, ascii, fixed, node32, u32, u256 } from './encodings.js';
import { ff1Encrypt } from './ff1.js';

export const NONCE_RADIX = 10;
export const NONCE_DIGITS = 6;

export const DAY_KEY_BYTES_LENGTH = 16;

if (NONCE_RADIX ** NONCE_DIGITS !== MAX_NONCE) {
  throw new Error(`FF1 domain ${NONCE_RADIX}^${NONCE_DIGITS} does not match MAX_NONCE ${MAX_NONCE}`);
}

const HKDF_SALT_LABEL = 'SIPA-V2-NONCE-HKDF-SALT-v1';
const DAY_KEY_LABEL = 'SIPA-V2-NONCE-DAY-KEY-v1';
const DAY_KEY_ID_LABEL = 'SIPA-V2-NONCE-DAY-KEY-ID-v1';
const TWEAK_LABEL = 'SIPA-V2-NONCE-FF1-TWEAK-v1';

export type ResolutionIndexInput = {
  /** `K_nonce_master`, the resolver's 32 secret bytes. */
  master: Uint8Array;
  chainId: bigint;
  registry: Uint8Array;
  node: Uint8Array;
  day: number;
  /** The durable per-(node, day) counter, in `[0, MAX_NONCE)`. */
  counter: number;
};

export function deploymentSalt(chainId: bigint, registry: Uint8Array): Buffer {
  return Buffer.from(
    sha256(
      Buffer.concat(
        [ascii(HKDF_SALT_LABEL), u256(chainId), address20(registry, 'registry')])
    )
  );
}

/**
 * Derives `K_day`, the FF1 key for one UTC day.
 */
export function deriveDayKey(master: Uint8Array, salt: Uint8Array, day: number): Buffer {
  const info = Buffer.concat([ascii(DAY_KEY_LABEL), u32(day, 'day')]);
  const IKM = fixed(master, 32, 'master key');
  const saltBuf = fixed(salt, 32, 'deployment salt')
  return Buffer.from(
    hkdf(sha256, IKM, saltBuf, info, DAY_KEY_BYTES_LENGTH),
  );
}

/** `dayKeyId` from `K_day` */
export function dayKeyId(dayKey: Uint8Array): Buffer {
  return Buffer.from(
    sha256(
      Buffer.concat([
        ascii(DAY_KEY_ID_LABEL), 
        fixed(dayKey, DAY_KEY_BYTES_LENGTH, 'day key')])
    )
  );
}

/** Computes `T` */
export function nonceTweak(node: Uint8Array): Buffer {
  return Buffer.from(sha256(Buffer.concat([ascii(TWEAK_LABEL), node32(node)])));
}

export function allocateNonce(dayKey: Uint8Array, tweak: Uint8Array, counter: number): number {
  if (!Number.isInteger(counter) || counter < 0 || counter >= MAX_NONCE) {
    throw new Error(`counter out of range: ${counter}`);
  }
  const numerals = ff1Encrypt(
    fixed(dayKey, DAY_KEY_BYTES_LENGTH, 'day key'),
    fixed(tweak, 32, 'tweak'),
    NONCE_RADIX,
    digits6(counter),
  );
  return integer(numerals);
}

/** Runs the whole derivation for one allocation. */
export function resolutionNonce(input: ResolutionIndexInput): { nonce: number; dayKeyId: Buffer } {
  const salt = deploymentSalt(input.chainId, input.registry);
  const dayKey = deriveDayKey(input.master, salt, input.day);
  return {
    nonce: allocateNonce(dayKey, nonceTweak(input.node), input.counter),
    dayKeyId: dayKeyId(dayKey),
  };
}

/** Split 10-base integer < 10^6 into array of 6 digits . */
function digits6(counter: number): number[] {
  const numerals = new Array<number>(NONCE_DIGITS);
  let rest = counter;
  for (let i = NONCE_DIGITS - 1; i >= 0; i--) {
    numerals[i] = rest % NONCE_RADIX;
    rest = Math.floor(rest / NONCE_RADIX);
  }
  return numerals;
}

/** digits to integer */
function integer(numerals: readonly number[]): number {
  return numerals.reduce((value, numeral) => value * NONCE_RADIX + numeral, 0);
}
