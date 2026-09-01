// FF1 format-preserving encryption, as specified by NIST SP 800-38G
// (https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-38Gr1.2pd.pdf). 
// This is the permutation the SIPA resolution index is sampled from.
import { createCipheriv } from 'node:crypto';

const ROUNDS = 10;
const AES_BLOCK_BYTES = 16;
// spec L355 const
export const FF1_MIN_DOMAIN = 1_000_000n;
export const MAX_LEN = 4096;

/** The `b`, `d` and `S`-block count of a profile. Exported so tests can pin the derivation and the branch it picks. */
export function ff1Parameters(radix: number, n: number): { b: number; d: number; blocks: number } {
  // L375, L377, L378
  const v = n - (n >> 1);
  const b = ceilDiv(bitLength(BigInt(radix) ** BigInt(v) - 1n), 8);
  const d = 4 * ceilDiv(b, 4) + 4;
  return { b, d, blocks: ceilDiv(d, AES_BLOCK_BYTES) };
}

/** spec Algorithm 5: FF1.Encrypt (L358-L391)*/
export function ff1Encrypt(key: Uint8Array, tweak: Uint8Array, radix: number, x: readonly number[]): number[] {
  validate(key, tweak, radix, x);

  const n = x.length;
  const t = tweak.length;
  const u = n >> 1;
  const v = n - u;
  const base = BigInt(radix);
  const moduli = [base ** BigInt(u), base ** BigInt(v)];
  const { b, d, blocks } = ff1Parameters(radix, n);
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
  return [...intToNumerals(left, base, u), ...intToNumerals(right, base, v)];
}

/** spec Algorithm 5: FF1.Encrypt, steps 6.ii, 6.iii (L382-L384) */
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

/** spec Algorithm 4: PRF (L320-L336) */
function prf(key: Uint8Array, input: Buffer): Buffer {
  const cbc = createCipheriv(`aes-${key.length * 8}-cbc`, key, Buffer.alloc(AES_BLOCK_BYTES));
  cbc.setAutoPadding(false);
  const out = Buffer.concat([cbc.update(input), cbc.final()]);
  return out.subarray(out.length - AES_BLOCK_BYTES);
}

function cipher(key: Uint8Array, block: Buffer): Buffer {
  const ecb = createCipheriv(`aes-${key.length * 8}-ecb`, key, null);
  ecb.setAutoPadding(false);
  return Buffer.concat([ecb.update(block), ecb.final()]);
}

/** spec Algorithm 5: FF1.Encrypt Prerequisites */
function validate(key: Uint8Array, tweak: Uint8Array, radix: number, x: readonly number[]): void {
  if (![16, 24, 32].includes(key.length)) {
    throw new Error(`AES key is ${key.length} bytes, expected 16, 24 or 32`);
  }
  if (!Number.isInteger(radix) || radix < 2 || radix > 1 << 16) {
    throw new Error(`radix out of range: ${radix}`);
  }
  const n = x.length;
  if (n < 2 || n > MAX_LEN) {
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
