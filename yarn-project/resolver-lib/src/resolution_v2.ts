// The SIPA resolution derivation.
// The TS reference the Solidity module `ResolverV2.sol`.
import { DST_BN254, MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { bn254 } from '@noble/curves/bn254.js';

import { type Fp12, type G1Affine, type G2Affine, R, g1Mul, pairing, serializeFp12 } from './bn254.js';
import { type DleqProof, type ProofContext, proveDleq, serializeProofContext, verifyDleq } from './dleq.js';
import { address20, u32, u256 } from './encodings.js';
import { type IndexMessage, hashToG1, serializeIndexMessage } from './hash_to_g1.js';
import { hashToScalar } from './hash_to_scalar.js';

const DST_BN254_STRING = DST_BN254.toString('ascii');

/** The exact CCIP response length: seven static ABI words. */
export const RESPONSE_BYTES = 224;

/** The deployment, record and index inputs of one resolution; the caller supplies authoritative values. */
export type ResolutionV2Input = {
  chainId: bigint;
  /** The registry address, as 20 bytes in display order. */
  registry: Uint8Array;
  /** The raw 32 bytes of the ENS namehash node. */
  node: Uint8Array;
  /** The resolver operator's secret scalar behind the registered pair (A1, A2). */
  a: bigint;
  /** The user's registered BN254 G2 key. */
  b2: G2Affine;
  day: number;
  nonce: number;
};

/** Every intermediate of the derivation. */
export type ResolutionV2Derivation = {
  a1: G1Affine;
  /** The 284-byte hash-to-G1 message. */
  msg: Buffer;
  p: G1Affine;
  v: G1Affine;
  /** `ser_gt(e(V, B2))`: exactly 384 bytes. */
  gtBytes: Buffer;
  /** `hash_to_scalar(gtBytes, r, DST_BN254)`; zero is valid. It salts the recipient commitment and the
   *  recovery commitment. */
  sharedSecretSalt: bigint;
};

function requireScalar(value: bigint, order: bigint, what: string) {
  if (value <= 0n || value >= order) {
    throw new Error(`${what} is not a canonical non-zero scalar`);
  }
}

/** `ser_gt(S)` for a pairing output `S`. */
export function serGt(s: Fp12): Buffer {
  return serializeFp12(s);
}

/** The shared secret salt from one 384-byte `ser_gt(S)`. */
export function deriveSharedSecretSalt(gtBytes: Uint8Array): bigint {
  return hashToScalar(gtBytes, R, DST_BN254_STRING);
}

export function deriveResolutionV2(input: ResolutionV2Input): ResolutionV2Derivation {
  requireScalar(input.a, R, 'resolver scalar a');
  const a1 = g1Mul(input.a);
  const message: IndexMessage = {
    chainId: input.chainId,
    registry: input.registry,
    node: input.node,
    a1,
    b2: input.b2,
    day: input.day,
    nonce: input.nonce,
  };
  const msg = serializeIndexMessage(message);
  const p = hashToG1(msg);
  const v = bn254.G1.Point.fromAffine(p).multiply(input.a).toAffine();
  const gtBytes = serGt(pairing(v, input.b2));
  return { a1, msg, p, v, gtBytes, sharedSecretSalt: deriveSharedSecretSalt(gtBytes) };
}

/** The recipient's route to the same secret: `ser_gt(e(P, [b]A2))`, with no resolver response. */
export function deriveSharedSecretAsRecipient(b: bigint, a2: G2Affine, p: G1Affine): Buffer {
  requireScalar(b, R, 'recipient scalar b');
  const w = bn254.G2.Point.fromAffine(a2).multiply(b).toAffine();
  return serGt(pairing(p, w));
}

export type RecipientResolutionInput = {
  chainId: bigint;
  registry: Uint8Array; // The registry address
  node: Uint8Array; // ENS namehash
  b: bigint; // User's secret scalar
  a1: G1Affine; // Resolver's A1 pubkey
  a2: G2Affine; // Resolver's A2 pubkey
  day: number;
  nonce: number;
};

/** What the recipient re-derives from one `(day, nonce)`. */
export type RecipientResolutionDerivation = {
  msg: Buffer; // 284 bytes serialized index message
  gtBytes: Buffer; // 384 bytes `ser_gt(e(P, [b]A2))`
  sharedSecretSalt: bigint;
};

/** The note-driven wallet path. */
export function deriveResolutionAsRecipient(input: RecipientResolutionInput): RecipientResolutionDerivation {
  requireScalar(input.b, R, 'recipient scalar b');
  const b2 = bn254.G2.Point.BASE.multiply(input.b).toAffine();
  const message: IndexMessage = {
    chainId: input.chainId,
    registry: input.registry,
    node: input.node,
    a1: input.a1,
    b2,
    day: input.day,
    nonce: input.nonce,
  };
  const msg = serializeIndexMessage(message);
  const p = hashToG1(msg);
  const gtBytes = deriveSharedSecretAsRecipient(input.b, input.a2, p);
  return { msg, gtBytes, sharedSecretSalt: deriveSharedSecretSalt(gtBytes) };
}

/** The DLEQ proof over the caller-built 432-byte context (`serializeProofContext`), self-verified. */
export function proveResolutionV2(a: bigint, ctx: ProofContext, derivation: ResolutionV2Derivation): DleqProof {
  const ctxBytes = serializeProofContext(ctx);
  const proof = proveDleq(a, derivation.p, ctxBytes);
  if (!verifyDleq(derivation.a1, derivation.p, derivation.v, proof, ctxBytes)) {
    throw new Error('DLEQ self-verification failed');
  }
  return proof;
}

/** The exact 224-byte CCIP response: `abi.encode(Vx, Vy, c, z, uint32 day, uint32 nonce, address expectedSIPA)`.
 *  Each value is one 32-byte ABI word; the `uint32` and `address` words are left-padded with zeros here only. */
export function encodeResponseV2(
  v: G1Affine,
  proof: DleqProof,
  day: number,
  nonce: number,
  expectedSipa: Uint8Array,
): Buffer {
  if (nonce < 0 || nonce >= MAX_NONCE) {
    throw new Error(`nonce is out of bounds: ${nonce}`);
  }
  const out = Buffer.concat([
    u256(v.x),
    u256(v.y),
    u256(proof.c),
    u256(proof.z),
    Buffer.concat([Buffer.alloc(28), u32(day, 'day')]),
    Buffer.concat([Buffer.alloc(28), u32(nonce, 'nonce')]),
    Buffer.concat([Buffer.alloc(12), address20(expectedSipa, 'expectedSIPA')]),
  ]);
  if (out.length !== RESPONSE_BYTES) {
    throw new Error(`response is ${out.length} bytes, expected ${RESPONSE_BYTES}`);
  }
  return out;
}
