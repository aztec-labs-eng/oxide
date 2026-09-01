// RFC 6979 section 3.2 deterministic nonce generation, instantiated with HMAC-SHA256. The DLEQ prover draws
// its commitment scalar `t` from it, so one proof context always yields one proof and no ambient RNG can
// weaken the proof (engineering-design-docs/sipa_v2.md, section 6.9).
import { toBufferBE } from '@aztec/foundation/bigint-buffer';

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

/** RFC 6979 `bits2int`: the leftmost `qlen` bits of `bytes`, as an integer. */
function bits2int(bytes: Uint8Array, qlen: number): bigint {
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  const blen = bytes.length * 8;
  return blen > qlen ? value >> BigInt(blen - qlen) : value;
}

/**
 * Derives the first RFC 6979 candidate `t` with `1 <= t < q` for the private integer `x` and the message
 * digest `h1`. `q` must fit 256 bits, so each HMAC output covers one candidate.
 */
export function rfc6979Nonce(q: bigint, x: bigint, h1: Uint8Array): bigint {
  if (x <= 0n || x >= q) {
    throw new Error('private integer out of range');
  }
  const qlen = q.toString(2).length;
  if (qlen > 256) {
    throw new Error(`q is ${qlen} bits, expected at most 256`);
  }
  const rlen = Math.ceil(qlen / 8);
  // `bits2octets(h1)` is `int2octets(bits2int(h1) mod q)`.
  const seed = Buffer.concat([toBufferBE(x, rlen), toBufferBE(bits2int(h1, qlen) % q, rlen)]);

  let v = Buffer.alloc(32, 0x01);
  let k = Buffer.alloc(32, 0x00);
  k = Buffer.from(hmac(sha256, k, Buffer.concat([v, Buffer.from([0x00]), seed])));
  v = Buffer.from(hmac(sha256, k, v));
  k = Buffer.from(hmac(sha256, k, Buffer.concat([v, Buffer.from([0x01]), seed])));
  v = Buffer.from(hmac(sha256, k, v));

  for (;;) {
    v = Buffer.from(hmac(sha256, k, v));
    const t = bits2int(v, qlen);
    if (t >= 1n && t < q) {
      return t;
    }
    k = Buffer.from(hmac(sha256, k, Buffer.concat([v, Buffer.from([0x00])])));
    v = Buffer.from(hmac(sha256, k, v));
  }
}
