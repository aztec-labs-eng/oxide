// The enclave's MLKEM1024-P384 key, with OpenSSL (Node's `node:crypto`) for every operation on the secret key: ML-KEM-1024
// key generation and decapsulation, and P-384 ECDH. Node 24 with OpenSSL 3.5 has native ML-KEM. Clients do not import
// this module, so it may use `node:*`.
//
// Key generation and decapsulation follow MLKEM1024-P384 in the IETF CFRG hybrid-KEM draft, as
// `@noble/post-quantum`'s `ml_kem1024_p384` implements it:
// - expand a 32-byte seed with SHAKE256 to 112 bytes: the 64-byte ML-KEM seed `d || z`, then the 48-byte P-384 scalar;
// - shared secret = SHA3-256(ss_mlkem || ss_ecdh || ct_ecdh || pk_ecdh || "MLKEM1024-P384").
import * as nodeCrypto from 'node:crypto';
import { type KeyObject, createHash, createPrivateKey, createPublicKey, diffieHellman, randomBytes } from 'node:crypto';

import {
  type EnclaveEncryptionKeypair,
  type EncryptionPrivateKey,
  EncryptionPublicKey,
  MLKEM1024_BYTES,
  P384_POINT_BYTES,
} from './encryption.js';

/**
 * `crypto.decapsulate` (Node 24.7+ with OpenSSL 3.5). The installed `@types/node` predates it. Fail at load time, not
 * at the first request, when the runtime lacks native ML-KEM: the enclave must never fall back to JS for this key.
 */
const decapsulate = (nodeCrypto as unknown as { decapsulate?: (key: KeyObject, ciphertext: Buffer) => Buffer })
  .decapsulate;
if (typeof decapsulate !== 'function') {
  throw new Error('MLKEM1024-P384 needs native ML-KEM: Node 24.7 or later with OpenSSL 3.5');
}

const SEED_BYTES = 32;
const MLKEM_SEED_BYTES = 64;
const P384_SCALAR_BYTES = 48;
const LABEL = Buffer.from('MLKEM1024-P384', 'ascii');
const P384_ORDER = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;

/** The enclave's decapsulation key. Both parts are OpenSSL `KeyObject`s, which clone to worker threads as-is. */
export class NativeEncryptionPrivateKey implements EncryptionPrivateKey {
  /** The uncompressed SEC1 P-384 public point. */
  public readonly ecdhPublic: Buffer;

  constructor(
    /** The ML-KEM-1024 decapsulation key. */
    public readonly mlkem: KeyObject,
    /** The P-384 ECDH private key. */
    public readonly ecdh: KeyObject,
  ) {
    this.ecdhPublic = sec1FromKey(ecdh);
  }

  decapsulate(enc: Uint8Array): Promise<Uint8Array> {
    const encBuf = Buffer.from(enc);
    if (encBuf.length !== MLKEM1024_BYTES + P384_POINT_BYTES) {
      throw new Error(`expected a ${MLKEM1024_BYTES + P384_POINT_BYTES}-byte MLKEM1024-P384 encapsulation`);
    }
    const ctMlkem = encBuf.subarray(0, MLKEM1024_BYTES);
    const ctEcdh = encBuf.subarray(MLKEM1024_BYTES);
    const ssMlkem = decapsulate!(this.mlkem, ctMlkem);
    // `diffieHellman` returns the X coordinate of the shared point and rejects a point that is not on the curve.
    const ssEcdh = diffieHellman({ privateKey: this.ecdh, publicKey: keyFromSec1(ctEcdh) });
    return Promise.resolve(
      createHash('sha3-256')
        .update(Buffer.concat([ssMlkem, ssEcdh, ctEcdh, this.ecdhPublic, LABEL]))
        .digest(),
    );
  }
}

/**
 * Generate the enclave's MLKEM1024-P384 keypair from a fresh 32-byte seed. The seed lives only inside this function. A
 * test may pass a seed to compare with another implementation.
 */
export function generateEncryptionKeypair(seed: Buffer = randomBytes(SEED_BYTES)): Promise<EnclaveEncryptionKeypair> {
  if (seed.length !== SEED_BYTES) {
    throw new Error(`expected a ${SEED_BYTES}-byte seed`);
  }
  const expanded = createHash('shake256', { outputLength: MLKEM_SEED_BYTES + P384_SCALAR_BYTES })
    .update(seed)
    .digest();
  const mlkem = createPrivateKey({
    key: expanded.subarray(0, MLKEM_SEED_BYTES),
    format: 'raw-seed',
    asymmetricKeyType: 'ml-kem-1024',
  } as never);
  const ecdh = p384KeyFromScalar(expanded.subarray(MLKEM_SEED_BYTES));
  expanded.fill(0);
  const privateKey = new NativeEncryptionPrivateKey(mlkem, ecdh);
  const ek = createPublicKey(mlkem).export({ format: 'raw-public' } as never) as unknown as Buffer;
  return Promise.resolve({
    publicKey: EncryptionPublicKey.fromBytes(Buffer.concat([ek, privateKey.ecdhPublic])),
    privateKey,
  });
}

/**
 * Rebuild the keypair from its `KeyObject`s, for example after they cross to a worker thread. The public key derives
 * from the private parts.
 */
export function encryptionKeypairFromKeys(mlkem: KeyObject, ecdh: KeyObject): EnclaveEncryptionKeypair {
  const privateKey = new NativeEncryptionPrivateKey(mlkem, ecdh);
  const ek = createPublicKey(mlkem).export({ format: 'raw-public' } as never) as unknown as Buffer;
  return { publicKey: EncryptionPublicKey.fromBytes(Buffer.concat([ek, privateKey.ecdhPublic])), privateKey };
}

/** A P-384 private key from a 48-byte big-endian scalar. Rejects a scalar outside `[1, n - 1]`, as the draft does. */
function p384KeyFromScalar(scalar: Buffer): KeyObject {
  const value = BigInt(`0x${scalar.toString('hex')}`);
  if (value === 0n || value >= P384_ORDER) {
    throw new Error('MLKEM1024-P384 key generation: P-384 scalar out of range');
  }
  // An RFC 5915 key without the public point. OpenSSL derives the point when it loads the key.
  return createPrivateKey({
    key: Buffer.concat([
      // RFC 5915 ECPrivateKey with the P-384 OID, without the optional public key.
      Buffer.from('303e0201010430', 'hex'),
      scalar,
      Buffer.from('a00706052b81040022', 'hex'),
    ]),
    format: 'der',
    type: 'sec1',
  });
}

function sec1FromKey(key: KeyObject): Buffer {
  const jwk = createPublicKey(key).export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
}

function keyFromSec1(point: Buffer): KeyObject {
  if (point.length !== P384_POINT_BYTES || point[0] !== 0x04) {
    throw new Error('expected an uncompressed SEC1 P-384 point');
  }
  return createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-384',
      x: point.subarray(1, 49).toString('base64url'),
      y: point.subarray(49).toString('base64url'),
    },
    format: 'jwk',
  });
}
