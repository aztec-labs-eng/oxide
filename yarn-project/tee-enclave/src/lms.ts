// LMS hash-based signatures (RFC 8554, NIST SP 800-208) with LMOTS_SHA256_N24_W4 and the
// LMS_SHA256_M24_H* tree types from RFC 9858. This module imports only Node built-ins, so a
// keygen worker can run it straight from TypeScript source in tests.
import { createHash } from 'node:crypto';

export const LMOTS_SHA256_N24_W4 = 0x00000007;
/** RFC 9858 LMS type codes for SHA-256/192, by tree height. */
export const LMS_SHA256_M24_TYPES: Readonly<Record<number, number>> = { 5: 0x0a, 10: 0x0b, 15: 0x0c, 20: 0x0d };

export const LMS_N = 24;
/** Number of Winternitz chains for n = 24, w = 4. */
export const LMS_P = 51;
const W_MAX = 15;
const CHECKSUM_SHIFT = 4;
const OTS_SIGNATURE_LENGTH = 4 + LMS_N + LMS_P * LMS_N;
export const LMS_PUBLIC_KEY_LENGTH = 48;

const D_PBLC = 0x8080;
const D_MESG = 0x8181;
const D_LEAF = 0x8282;
const D_INTR = 0x8383;
const PRF_CHAIN_INDEX = 0xff;

export function lmsTypeForHeight(height: number): number {
  const type = LMS_SHA256_M24_TYPES[height];
  if (type === undefined) {
    throw new Error(`unsupported LMS tree height ${height}`);
  }
  return type;
}

export function lmsSignatureLength(height: number): number {
  return 4 + OTS_SIGNATURE_LENGTH + 4 + height * LMS_N;
}

export interface LmsPublicKey {
  height: number;
  identifier: Buffer;
  root: Buffer;
}

/** `u32 type || u32 otstype || I || T[1]`, the 48-byte public key. */
export function encodeLmsPublicKey(key: LmsPublicKey): Buffer {
  const out = Buffer.alloc(LMS_PUBLIC_KEY_LENGTH);
  out.writeUInt32BE(lmsTypeForHeight(key.height), 0);
  out.writeUInt32BE(LMOTS_SHA256_N24_W4, 4);
  key.identifier.copy(out, 8);
  key.root.copy(out, 24);
  return out;
}

export function decodeLmsPublicKey(encoded: Uint8Array): LmsPublicKey {
  if (encoded.length !== LMS_PUBLIC_KEY_LENGTH) {
    throw new Error(`LMS public key must be ${LMS_PUBLIC_KEY_LENGTH} bytes, got ${encoded.length}`);
  }
  const buf = Buffer.from(encoded);
  const type = buf.readUInt32BE(0);
  const height = Number(Object.keys(LMS_SHA256_M24_TYPES).find(h => LMS_SHA256_M24_TYPES[Number(h)] === type));
  if (!height || buf.readUInt32BE(4) !== LMOTS_SHA256_N24_W4) {
    throw new Error(`unsupported LMS public key types ${type}/${buf.readUInt32BE(4)}`);
  }
  return { height, identifier: buf.subarray(8, 24), root: buf.subarray(24, 48) };
}

// SHA-256 round constants and initial hash value (FIPS 180-4).
const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);
const IV = new Int32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const SCHEDULE = new Int32Array(64);

/**
 * Runs the Winternitz chain steps `j = from .. to - 1` on the 6-word value in `tmp`, in place:
 * `tmp = H(I || u32(q) || u16(i) || u8(j) || tmp)` truncated to 24 bytes.
 *
 * The 47-byte input always fits one SHA-256 block, so this is one compression per step on
 * 32-bit words, with no allocation. It runs about 13 times faster than `createHash` per step,
 * which keeps key generation for a 2^20 tree near one minute on four cores.
 */
export function chainSteps(id: Int32Array, q: number, i: number, from: number, to: number, tmp: Int32Array): void {
  const w = SCHEDULE;
  let h0 = tmp[0],
    h1 = tmp[1],
    h2 = tmp[2],
    h3 = tmp[3],
    h4 = tmp[4],
    h5 = tmp[5];
  for (let j = from; j < to; j++) {
    w[0] = id[0];
    w[1] = id[1];
    w[2] = id[2];
    w[3] = id[3];
    w[4] = q;
    w[5] = (i << 16) | (j << 8) | (h0 >>> 24);
    w[6] = (h0 << 8) | (h1 >>> 24);
    w[7] = (h1 << 8) | (h2 >>> 24);
    w[8] = (h2 << 8) | (h3 >>> 24);
    w[9] = (h3 << 8) | (h4 >>> 24);
    w[10] = (h4 << 8) | (h5 >>> 24);
    w[11] = (h5 << 8) | 0x80;
    w[12] = 0;
    w[13] = 0;
    w[14] = 0;
    w[15] = 47 * 8;
    for (let t = 16; t < 64; t++) {
      const a = w[t - 15];
      const b = w[t - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    let a = IV[0],
      b = IV[1],
      c = IV[2],
      d = IV[3],
      e = IV[4],
      f = IV[5],
      g = IV[6],
      h = IV[7];
    for (let t = 0; t < 64; t++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[t] + w[t]) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h0 = (a + IV[0]) | 0;
    h1 = (b + IV[1]) | 0;
    h2 = (c + IV[2]) | 0;
    h3 = (d + IV[3]) | 0;
    h4 = (e + IV[4]) | 0;
    h5 = (f + IV[5]) | 0;
  }
  tmp[0] = h0;
  tmp[1] = h1;
  tmp[2] = h2;
  tmp[3] = h3;
  tmp[4] = h4;
  tmp[5] = h5;
}

function toWords(bytes: Uint8Array, count: number): Int32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Int32Array(count);
  for (let k = 0; k < count; k++) {
    out[k] = view.getInt32(k * 4);
  }
  return out;
}

function writeWords(words: Int32Array, out: Uint8Array, offset: number): void {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let k = 0; k < words.length; k++) {
    view.setInt32(offset + k * 4, words[k]);
  }
}

function h24(...parts: Uint8Array[]): Buffer {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(part);
  }
  return hash.digest().subarray(0, LMS_N);
}

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0);
  return out;
}

function u16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}

/** The secret inputs of one LMS tree. `seed` derives every one-time key (SP 800-208 Appendix A). */
export interface LmsTreeSecret {
  height: number;
  identifier: Uint8Array;
  seed: Uint8Array;
}

/** `x[q][i] = H(I || u32(q) || u16(i) || 0xff || SEED)`, then `steps` chain steps from there. */
function chainFromSeed(secret: LmsTreeSecret, id: Int32Array, q: number, i: number, steps: number): Int32Array {
  const tmp = toWords(secret.seed, 6);
  chainSteps(id, q, i, PRF_CHAIN_INDEX, PRF_CHAIN_INDEX + 1, tmp);
  chainSteps(id, q, i, 0, steps, tmp);
  return tmp;
}

/** The leaf `T[2^h + q] = H(I || u32(2^h + q) || D_LEAF || K)`, where K is the LM-OTS public key of leaf q. */
export function computeLeaf(secret: LmsTreeSecret, q: number): Buffer {
  const id = toWords(secret.identifier, 4);
  const ends = Buffer.alloc(LMS_P * LMS_N);
  for (let i = 0; i < LMS_P; i++) {
    writeWords(chainFromSeed(secret, id, q, i, W_MAX), ends, i * LMS_N);
  }
  const otsKey = h24(secret.identifier, u32(q), u16(D_PBLC), ends);
  return h24(secret.identifier, u32((1 << secret.height) + q), u16(D_LEAF), otsKey);
}

function interiorNode(identifier: Uint8Array, r: number, left: Uint8Array, right: Uint8Array): Buffer {
  return h24(identifier, u32(r), u16(D_INTR), left, right);
}

/**
 * Number of bytes for every node `T[r]`, `1 <= r < 2^(h+1)`, stored at `r * 24`. A 2^20 tree
 * takes 50 MB.
 */
export function lmsTreeByteLength(height: number): number {
  return (1 << (height + 1)) * LMS_N;
}

function nodeAt(tree: Uint8Array, r: number): Uint8Array {
  return tree.subarray(r * LMS_N, (r + 1) * LMS_N);
}

/** Writes the leaves `first .. first + 2^k - 1` and every node above them inside that subtree. */
export function buildSubtree(secret: LmsTreeSecret, tree: Uint8Array, first: number, subtreeHeight: number): void {
  const leafBase = 1 << secret.height;
  for (let q = first; q < first + (1 << subtreeHeight); q++) {
    tree.set(computeLeaf(secret, q), (leafBase + q) * LMS_N);
  }
  for (let level = 1; level <= subtreeHeight; level++) {
    const base = (leafBase + first) >> level;
    for (let r = base; r < base + (1 << (subtreeHeight - level)); r++) {
      tree.set(interiorNode(secret.identifier, r, nodeAt(tree, 2 * r), nodeAt(tree, 2 * r + 1)), r * LMS_N);
    }
  }
}

/** Fills the nodes above the subtrees of height `subtreeHeight` and returns the root `T[1]`. */
export function buildTop(secret: LmsTreeSecret, tree: Uint8Array, subtreeHeight: number): Buffer {
  for (let r = (1 << (secret.height - subtreeHeight)) - 1; r >= 1; r--) {
    tree.set(interiorNode(secret.identifier, r, nodeAt(tree, 2 * r), nodeAt(tree, 2 * r + 1)), r * LMS_N);
  }
  return Buffer.from(nodeAt(tree, 1));
}

function messageDigits(identifier: Uint8Array, q: number, c: Uint8Array, message: Uint8Array): Uint8Array {
  const digest = h24(identifier, u32(q), u16(D_MESG), c, message);
  let sum = 0;
  for (let i = 0; i < 2 * LMS_N; i++) {
    sum += W_MAX - ((digest[i >> 1] >> (4 - 4 * (i & 1))) & 0xf);
  }
  sum <<= CHECKSUM_SHIFT;
  const out = new Uint8Array(LMS_P);
  for (let i = 0; i < 2 * LMS_N; i++) {
    out[i] = (digest[i >> 1] >> (4 - 4 * (i & 1))) & 0xf;
  }
  out[48] = (sum >> 12) & 0xf;
  out[49] = (sum >> 8) & 0xf;
  out[50] = (sum >> 4) & 0xf;
  return out;
}

/**
 * Signs `message` with leaf `q`. The caller must make sure that no other call ever signs with
 * the same `q` under the same key: two LM-OTS signatures from one leaf let anyone forge.
 */
export function lmsSignWithLeaf(
  secret: LmsTreeSecret,
  tree: Uint8Array,
  q: number,
  message: Uint8Array,
  c: Uint8Array,
): Buffer {
  if (!Number.isInteger(q) || q < 0 || q >= 1 << secret.height) {
    throw new Error(`LMS leaf index ${q} is out of range`);
  }
  if (c.length !== LMS_N) {
    throw new Error(`LMS randomizer must be ${LMS_N} bytes`);
  }
  const id = toWords(secret.identifier, 4);
  const digits = messageDigits(secret.identifier, q, c, message);
  const out = Buffer.alloc(lmsSignatureLength(secret.height));
  out.writeUInt32BE(q, 0);
  out.writeUInt32BE(LMOTS_SHA256_N24_W4, 4);
  Buffer.from(c).copy(out, 8);
  for (let i = 0; i < LMS_P; i++) {
    writeWords(chainFromSeed(secret, id, q, i, digits[i]), out, 8 + LMS_N + i * LMS_N);
  }
  out.writeUInt32BE(lmsTypeForHeight(secret.height), 4 + OTS_SIGNATURE_LENGTH);
  let r = (1 << secret.height) + q;
  for (let level = 0; level < secret.height; level++) {
    out.set(nodeAt(tree, r ^ 1), 8 + OTS_SIGNATURE_LENGTH + level * LMS_N);
    r >>= 1;
  }
  return out;
}

/** Returns the root that `signature` gives for `message`, or undefined if it is malformed. */
export function lmsComputeRoot(
  height: number,
  identifier: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Buffer | undefined {
  const sig = Buffer.from(signature);
  if (sig.length !== lmsSignatureLength(height)) {
    return undefined;
  }
  const q = sig.readUInt32BE(0);
  if (
    sig.readUInt32BE(4) !== LMOTS_SHA256_N24_W4 ||
    sig.readUInt32BE(4 + OTS_SIGNATURE_LENGTH) !== lmsTypeForHeight(height) ||
    q >= 1 << height
  ) {
    return undefined;
  }
  const id = toWords(identifier, 4);
  const digits = messageDigits(identifier, q, sig.subarray(8, 8 + LMS_N), message);
  const ends = Buffer.alloc(LMS_P * LMS_N);
  for (let i = 0; i < LMS_P; i++) {
    const offset = 8 + LMS_N + i * LMS_N;
    const tmp = toWords(sig.subarray(offset, offset + LMS_N), 6);
    chainSteps(id, q, i, digits[i], W_MAX, tmp);
    writeWords(tmp, ends, i * LMS_N);
  }
  const otsKey = h24(identifier, u32(q), u16(D_PBLC), ends);
  let r = (1 << height) + q;
  let node = h24(identifier, u32(r), u16(D_LEAF), otsKey);
  for (let level = 0; level < height; level++) {
    const offset = 8 + OTS_SIGNATURE_LENGTH + level * LMS_N;
    const sibling = sig.subarray(offset, offset + LMS_N);
    node = r & 1 ? interiorNode(identifier, r >> 1, sibling, node) : interiorNode(identifier, r >> 1, node, sibling);
    r >>= 1;
  }
  return node;
}

export function lmsVerify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  const key = decodeLmsPublicKey(publicKey);
  const root = lmsComputeRoot(key.height, key.identifier, message, signature);
  return root !== undefined && root.equals(key.root);
}

/** Work handed to each keygen worker. All workers share `tree` and take subtrees from `nextSubtree`. */
export interface LmsKeygenJob {
  secret: LmsTreeSecret;
  tree: SharedArrayBuffer;
  nextSubtree: SharedArrayBuffer;
  subtreeHeight: number;
}

/** Builds subtrees until none is left. Each subtree index comes from one `Atomics.add`, so no two workers build the same one. */
export function runKeygenJob(job: LmsKeygenJob): number {
  const tree = new Uint8Array(job.tree);
  const next = new Int32Array(job.nextSubtree);
  const subtrees = 1 << (job.secret.height - job.subtreeHeight);
  let built = 0;
  for (let s = Atomics.add(next, 0, 1); s < subtrees; s = Atomics.add(next, 0, 1)) {
    buildSubtree(job.secret, tree, s << job.subtreeHeight, job.subtreeHeight);
    built++;
  }
  return built;
}
