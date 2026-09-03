import type { Address, Hex, PublicClient } from 'viem';

import { encodeSetData } from './account.js';
import { type PackedUserOperation, buildUserOp, getUserOpHash } from './entrypoint.js';

/**
 * The XMTP binding a registration installs in its owner's 4337 account.
 *
 * A contact resolves a tag to an account and reads the account's KV slot to learn where to reach its owner, so an
 * account with an empty slot is unreachable. The account itself is the only writer (`setData` is
 * `onlyEntryPointOrSelf`), and at registration time it has no r1 key yet — so the write has to be a UserOp signed by
 * the bootstrap key, which the account validates as a raw secp256k1 signature over the v0.8 `userOpHash`.
 *
 * Nobody is online to build that UserOp when the sweep lands, so the controller rebuilds exactly one permitted
 * operation from the registration record and the client signs that operation ahead of time. Everything the operation
 * contains is either a constant of this module or a value the record already commits to — the binding VALUE rides in
 * the consent-signed `recordData`, never in the swappable `proofs` — so the client and the controller can only ever
 * arrive at the same bytes.
 */

/** The canonical ERC-4337 EntryPoint v0.8. `OxideAccount.entryPoint()` pins it, and it is the EIP-712
 *  `verifyingContract` every `userOpHash` is bound to. */
export const ENTRY_POINT_V08 = '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108' as Address;

/** `keccak256("OBSIDION_XMTP_BINDING")` — the account KV slot the binding envelope lives under. Version-free: the
 *  envelope value carries its own version byte, so the slot survives a format bump. */
export const XMTP_KV_KEY = '0xa2684cf36ba4706c4ba1942d74b2fc793bfe7e67efe35bbf7651f96ada8afe26' as Hex;

/** The binding UserOp's nonce. Zero, because a registration is the account's first operation. */
export const XMTP_BINDING_USER_OP_NONCE = 0n;

/** The gas the controller hardcodes for the binding write. Not negotiable and not transported: the operation is
 *  rebuilt on L1 from these exact numbers, so a client that quotes anything else signs a hash the EntryPoint never
 *  computes. `RegistrationController` holds the same three values. */
export const XMTP_BINDING_USER_OP_GAS = {
  verificationGasLimit: 150_000n,
  callGasLimit: 400_000n,
  preVerificationGas: 0n,
};

export interface XmtpBindingUserOpArgs {
  /** The owner's predicted 4337 account — `predictAccountAddressLocally(factory, bootstrapKey)`, and the `owner` the
   *  registration record names. */
  account: Address;
  /** The signed binding envelope, byte-identical to the one in the registration record. */
  binding: Hex;
}

/** The one operation the controller will rebuild: `setData(XMTP_KV_KEY, binding)` sent to the account itself (not an
 *  ERC-7821 batch), from nonce 0, with no initCode and no paymaster. The zero gas price makes the required prefund
 *  zero, so a freshly deployed account holding no ETH passes validation and the bundler absorbs the gas. Nothing here
 *  is a parameter beyond the two the record commits to. */
export function buildXmtpBindingUserOp({ account, binding }: XmtpBindingUserOpArgs): PackedUserOperation {
  return buildUserOp({
    sender: account,
    nonce: XMTP_BINDING_USER_OP_NONCE,
    callData: encodeSetData(XMTP_KV_KEY, binding),
    gas: { ...XMTP_BINDING_USER_OP_GAS, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n },
  });
}

/**
 * The operation plus the hash to sign. The hash comes from the EntryPoint itself rather than a local transcription of
 * EIP-712: a client that approximates it produces a signature that fails only at sweep, on-chain, once per
 * registration. Sign the hash with `signK1UserOpHash` — the account recovers a raw 65-byte secp256k1 signature
 * against its bootstrap key, with no ERC-191 prefix.
 */
export async function buildXmtpBindingUserOpForSigning(
  publicClient: PublicClient,
  args: XmtpBindingUserOpArgs,
): Promise<{ userOp: PackedUserOperation; userOpHash: Hex }> {
  const userOp = buildXmtpBindingUserOp(args);
  return { userOp, userOpHash: await getUserOpHash(publicClient, ENTRY_POINT_V08, userOp) };
}

/** The operation the controller rebuilds at sweep: the same constrained op, carrying the signature the proofs
 *  transported, so it is submittable through `handleOps` as-is. */
export function signedXmtpBindingUserOp(account: Address, binding: Hex, signature: Hex): PackedUserOperation {
  return { ...buildXmtpBindingUserOp({ account, binding }), signature };
}
