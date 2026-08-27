// FF1 format-preserving encryption, as specified by NIST SP 800-38G and its Revision 1 second public draft. This is
// the permutation the SIPA v2 resolution index is sampled from. It stays general over radix, numeral count and AES key
// size so the published NIST and ACVP conformance vectors exercise the same code the resolver calls; the SIPA profile
// in resolution_index.ts pins radix 10, six numerals and AES-128.
import { createCipheriv } from 'node:crypto';

/** The Feistel round count FF1 fixes. */
const ROUNDS = 10;
const AES_BLOCK_BYTES = 16;

/** `radix^n` must reach this. Revision 1 raised the bound from 100 after the small-domain attacks of 2016-2018. */
export const FF1_MIN_DOMAIN = 1_000_000n;

/**
 * The largest numeral count this implementation accepts. SP 800-38G leaves `maxlen` to the implementation, subject to
 * `2 <= minlen <= maxlen < 2^32`; this bound keeps the `radix^v` used by `b` from becoming a pathological BigInt.
 */
export const FF1_MAX_NUMERALS = 4096;

/** The `b`, `d` and `S`-block count of a profile. Exported so tests can assert which branches their vectors reach. */
export function ff1Parameters(radix: number, n: number): { b: number; d: number; blocks: number } {
  const v = n - (n >> 1);
  // `b = ceil(ceil(v * log2(radix)) / 8)`. The inner ceiling is the bit length of `radix^v - 1`, evaluated in BigInt:
  // Revision 1 forbids floating point here because a floating-point log2 produced a real defect in Bouncy Castle.
  const b = ceilDiv(bitLength(BigInt(radix) ** BigInt(v) - 1n), 8);
  const d = 4 * ceilDiv(b, 4) + 4;
  return { b, d, blocks: ceilDiv(d, AES_BLOCK_BYTES) };
}

/**
 * Encrypts the numeral string `x` under `key` and `tweak`, returning a numeral string of the same length over the same
 * radix. Decryption is deliberately absent: the protocol never inverts the permutation and must not retain the mapping.
 */
export function ff1Encrypt(key: Uint8Array, tweak: Uint8Array, radix: number, x: readonly number[]): number[] {
  validate(key, tweak, radix, x);

  const n = x.length;
  const t = tweak.length;
  const u = n >> 1;
  const v = n - u;
  const base = BigInt(radix);
  const moduli = [base ** BigInt(u), base ** BigInt(v)];
  const { b, d, blocks } = ff1Parameters(radix, n);

  // The PRF input is `P || Q`, of which only the round byte and `NUM_radix(B)` change from one round to the next:
  //   P = [1]^1 || [2]^1 || [1]^1 || [radix]^3 || [10]^1 || [u mod 256]^1 || [n]^4 || [t]^4
  //   Q = T || [0]^((-t-b-1) mod 16) || [i]^1 || [NUM_radix(B)]^b
  const pad = (((-t - b - 1) % AES_BLOCK_BYTES) + AES_BLOCK_BYTES) % AES_BLOCK_BYTES;
  const roundOffset = AES_BLOCK_BYTES + t + pad;
  const pq = Buffer.alloc(roundOffset + 1 + b);
  pq[0] = 1;
  pq[1] = 2;
  pq[2] = 1;
  pq.writeUIntBE(radix, 3, 3);
  pq[6] = 10;
  pq[7] = u % 256;
  pq.writeUInt32BE(n, 8);
  pq.writeUInt32BE(t, 12);
  Buffer.from(tweak).copy(pq, AES_BLOCK_BYTES);

  let left = numeralsToInt(x.slice(0, u), base);
  let right = numeralsToInt(x.slice(u), base);
  for (let round = 0; round < ROUNDS; round++) {
    pq[roundOffset] = round;
    writeBigUIntBE(pq, right, roundOffset + 1, b);
    const y = bytesToInt(expand(key, pq, d, blocks));
    const next = (left + y) % moduli[round % 2];
    left = right;
    right = next;
  }
  // `ROUNDS` is even, so the halves are back to their original widths.
  return [...intToNumerals(left, base, u), ...intToNumerals(right, base, v)];
}

/** `S`, the first `d` bytes of `PRF(P || Q) || CIPH(R xor [1]^16) || CIPH(R xor [2]^16) || ...`. */
function expand(key: Uint8Array, input: Buffer, d: number, blocks: number): Buffer {
  const r = prf(key, input);
  if (blocks === 1) {
    return r.subarray(0, d);
  }
  const s = Buffer.alloc(blocks * AES_BLOCK_BYTES);
  r.copy(s, 0);
  const counter = Buffer.alloc(AES_BLOCK_BYTES);
  for (let j = 1; j < blocks; j++) {
    counter.writeUInt32BE(j, AES_BLOCK_BYTES - 4);
    cipher(key, xor(r, counter)).copy(s, j * AES_BLOCK_BYTES);
  }
  return s.subarray(0, d);
}

/** The FF1 `PRF`: CBC-MAC under a zero IV, keeping only the final block. */
function prf(key: Uint8Array, input: Buffer): Buffer {
  const cbc = createCipheriv(`aes-${key.length * 8}-cbc`, key, Buffer.alloc(AES_BLOCK_BYTES));
  cbc.setAutoPadding(false);
  const out = Buffer.concat([cbc.update(input), cbc.final()]);
  return out.subarray(out.length - AES_BLOCK_BYTES);
}

/** `CIPH_K`, one forward AES block. Revision 1 withdrew the inverse cipher, so only this direction is used. */
function cipher(key: Uint8Array, block: Buffer): Buffer {
  const ecb = createCipheriv(`aes-${key.length * 8}-ecb`, key, null);
  ecb.setAutoPadding(false);
  return Buffer.concat([ecb.update(block), ecb.final()]);
}

function validate(key: Uint8Array, tweak: Uint8Array, radix: number, x: readonly number[]): void {
  if (![16, 24, 32].includes(key.length)) {
    throw new Error(`AES key is ${key.length} bytes, expected 16, 24 or 32`);
  }
  if (!Number.isInteger(radix) || radix < 2 || radix > 1 << 16) {
    throw new Error(`radix out of range: ${radix}`);
  }
  const n = x.length;
  if (n < 2 || n > FF1_MAX_NUMERALS) {
    throw new Error(`numeral count out of range: ${n}`);
  }
  // Beyond 19 numerals even radix 2 clears the bound, so the power is only worth evaluating below that.
  if (n < 20 && BigInt(radix) ** BigInt(n) < FF1_MIN_DOMAIN) {
    throw new Error(`domain ${radix}^${n} is below the minimum of ${FF1_MIN_DOMAIN}`);
  }
  if (tweak.length > 0xffffffff) {
    throw new Error(`tweak is ${tweak.length} bytes, which overflows the FF1 length field`);
  }
  for (let i = 0; i < n; i++) {
    if (!Number.isInteger(x[i]) || x[i] < 0 || x[i] >= radix) {
      throw new Error(`numeral ${i} out of range for radix ${radix}: ${x[i]}`);
    }
  }
}

function numeralsToInt(numerals: readonly number[], base: bigint): bigint {
  let value = 0n;
  for (const numeral of numerals) {
    value = value * base + BigInt(numeral);
  }
  return value;
}

function intToNumerals(value: bigint, base: bigint, count: number): number[] {
  const numerals = new Array<number>(count);
  let rest = value;
  for (let i = count - 1; i >= 0; i--) {
    numerals[i] = Number(rest % base);
    rest /= base;
  }
  return numerals;
}

function bytesToInt(bytes: Buffer): bigint {
  return BigInt(`0x${bytes.toString('hex')}`);
}

function writeBigUIntBE(target: Buffer, value: bigint, offset: number, length: number): void {
  const hex = value.toString(16).padStart(length * 2, '0');
  if (hex.length !== length * 2) {
    throw new Error(`value needs more than ${length} bytes`);
  }
  target.write(hex, offset, 'hex');
}

function xor(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) {
    out[i] = a[i] ^ b[i];
  }
  return out;
}

function bitLength(value: bigint): number {
  return value.toString(2).length;
}

/** Integer ceiling division: no step of FF1 may round a floating-point ratio. */
function ceilDiv(dividend: number, divisor: number): number {
  return Math.floor(dividend / divisor) + (dividend % divisor === 0 ? 0 : 1);
}
