/**
 * Pre-flight replicas of the two checks the TEE runs before it produces a withdrawal-finalization
 * signature: (1) the signer pubkey is a value-1 leaf in the token's `approved_signers` public-data
 * map under the burn's anchor-block state, and (2) the K1 note signature verifies against that
 * pubkey over the same operation digest the enclave would sign. Running them client-side lets the
 * caller classify a bogus withdrawal (e.g. a poison log with a zeroed signature) as permanently
 * unclaimable before spending a TEE round-trip — the enclave would refuse anyway.
 *
 * Kept in lockstep with `tee-enclave/src/signer.ts` (private `validateSignerApproval` and
 * `verifyK1NoteSignature`). Any change to the enclave's check has to land here too.
 */
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { PublicDataWitness } from '@aztec/stdlib/trees';

import { publicInput } from '@oxide/oxide-lib/constrained.js';
import { computeSignerApprovalLeafSlot } from '@oxide/oxide-lib/hash.js';
import { verifyPublicDataMembership } from '@oxide/oxide-lib/membership.js';
import type { K1NoteSignature, SecpPublicKey } from '@oxide/oxide-lib/types.js';

import { secp256k1 } from '@noble/curves/secp256k1';

import { PermanentError } from './errors.js';

/**
 * Verifies the pubkey is registered (value == 1) in the token's `approved_signers` map at the
 * public-data root the caller anchored the check to. Throws a {@link PermanentError} on any
 * mismatch — the failure is deterministic, not something a retry can fix.
 */
export async function verifySignerApprovalWitness(args: {
  tokenAddress: AztecAddress;
  publicKey: SecpPublicKey;
  witness: PublicDataWitness;
  /** Public-data-tree root at the burn's anchor block; caller trusts this from their L1/node view. */
  publicDataTreeRoot: Fr;
}): Promise<void> {
  const expectedSlot = await computeSignerApprovalLeafSlot(args.tokenAddress, args.publicKey);
  const { leaf } = args.witness.leafPreimage;
  if (!leaf.slot.equals(expectedSlot)) {
    throw new PermanentError(`Signer approval witness slot mismatch: expected ${expectedSlot}, got ${leaf.slot}`);
  }
  if (!leaf.value.equals(new Fr(1n))) {
    throw new PermanentError(`Withdrawal signer is not TEE-approved (approved_signers value=${leaf.value})`);
  }
  await verifyPublicDataMembership(args.witness, publicInput(args.publicDataTreeRoot, 'trusted by the caller'));
}

/**
 * Verify an ECDSA secp256k1 signature against a 32-byte digest under the given uncompressed
 * pubkey. Mirrors `tee-enclave/src/signer.ts:verifyK1NoteSignature`; the enclave uses libsecp256k1
 * for side-channel-resistant *signing*, but any spec-conformant verifier agrees on validity, so
 * we use @noble/curves here to avoid the native-bindings dep on this side.
 */
export function verifyK1NoteSignature(signature: K1NoteSignature, digest: Fr, publicKey: SecpPublicKey): boolean {
  const rs = Buffer.concat([joinHalves(signature.rHi, signature.rLo), joinHalves(signature.sHi, signature.sLo)]);
  const pub = Buffer.concat([Buffer.from([0x04]), publicKey.x.toBuffer(), publicKey.y.toBuffer()]);
  // libsecp256k1's ecdsaVerify (what the enclave calls) accepts both low-S and high-S signatures;
  // match that by disabling noble's default low-S enforcement.
  return secp256k1.verify(rs, digest.toBuffer(), pub, { lowS: false });
}

function joinHalves(hi: Fr, lo: Fr): Buffer {
  return Buffer.concat([hi.toBuffer().subarray(16, 32), lo.toBuffer().subarray(16, 32)]);
}
