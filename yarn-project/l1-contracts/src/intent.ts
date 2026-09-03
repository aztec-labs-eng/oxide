import { type Address, type Hex, decodeAbiParameters, encodeAbiParameters } from 'viem';

import type { UserRecordArg } from './account_metadata_registry.js';
import type { DomainAuthArg } from './name_registry.js';

/**
 * The intent codec a SIPA broadcast and sweep share. Each SIPA commits to `intentHash = keccak256(intentData)`; the
 * data plus any `proofs` are revealed at sweep. The L2 broadcast carries the two blobs opaquely — `encodeIntentPayload`
 * frames them, `@oxide/oxide-lib` packs the frame into fields — and the relayer feeds them straight into
 * `SIPA.sweep(token, relayer, subsidyManager, intentData, proofs)` without knowing the intent. Only the per-intent
 * encoders below understand a specific record; the transport is generic.
 */

/** `abi.encode(bytes intentData, bytes proofs)` — the opaque frame the broadcast payload carries. */
const INTENT_PAYLOAD_ABI = [{ type: 'bytes' }, { type: 'bytes' }] as const;

export function encodeIntentPayload(intentData: Hex, proofs: Hex): Hex {
  return encodeAbiParameters(INTENT_PAYLOAD_ABI, [intentData, proofs]);
}

export function decodeIntentPayload(payload: Hex): { intentData: Hex; proofs: Hex } {
  const [intentData, proofs] = decodeAbiParameters(INTENT_PAYLOAD_ABI, payload);
  return { intentData, proofs };
}

/** The deposit intent's `intentData`: `abi.encode(bytes32 recipientCommitment)`. Proofs are empty. */
export function encodeDepositIntentData(recipientCommitment: Hex): Hex {
  return encodeAbiParameters([{ type: 'bytes32' }], [recipientCommitment]);
}

/** The `recordData` codec: `abi.encode(address owner, bytes32 nameHash, AccountMetadataRegistry.UserRecord record,
 *  bytes xmtpBinding)` — the slice the controller decodes to claim the name, write the record and install the
 *  messaging binding, and the exact bytes the owner's consent signature covers (`keccak256(recordData, chainId,
 *  accountMetadataRegistry)`). The binding VALUE belongs here rather than in `proofs`: the consent signature and the
 *  SIPA's CREATE2 address both commit to these bytes, so a relayer cannot substitute another inbox. `0x` means the
 *  registration installs no binding. */
const REGISTRATION_RECORD_ABI = [
  { name: 'owner', type: 'address' },
  { name: 'nameHash', type: 'bytes32' },
  {
    name: 'record',
    type: 'tuple',
    components: [
      { name: 'l2Address', type: 'bytes32' },
      { name: 'rollupVersion', type: 'uint256' },
      {
        name: 'publicKey',
        type: 'tuple',
        components: [
          { name: 'x', type: 'uint256' },
          { name: 'y', type: 'uint256' },
        ],
      },
      { name: 'resolverOperator', type: 'address' },
    ],
  },
  { name: 'xmtpBinding', type: 'bytes' },
] as const;

export function encodeRegistrationRecord(owner: Address, nameHash: Hex, record: UserRecordArg, xmtpBinding: Hex): Hex {
  return encodeAbiParameters(REGISTRATION_RECORD_ABI, [owner, nameHash, record, xmtpBinding]);
}

export function decodeRegistrationRecord(recordData: Hex): {
  owner: Address;
  nameHash: Hex;
  record: UserRecordArg;
  xmtpBinding: Hex;
} {
  const [owner, nameHash, record, xmtpBinding] = decodeAbiParameters(REGISTRATION_RECORD_ABI, recordData);
  return { owner, nameHash, record: record as UserRecordArg, xmtpBinding };
}

/** The full registration intent a registration SIPA commits to: the registration record plus the payment routing only
 *  `RegistrationController` reads (`beneficiaryId` selects the allowlisted fee funder, `recipientCommitment` is the
 *  L2 recipient the deposit remainder bridges to). */
export interface RegistrationIntent {
  owner: Address;
  nameHash: Hex;
  record: UserRecordArg;
  /** The signed XMTP binding envelope the controller writes into `owner`'s account; `0x` for none. */
  xmtpBinding: Hex;
  beneficiaryId: bigint;
  recipientCommitment: Hex;
}

const REGISTRATION_INTENT_ABI = [{ type: 'bytes' }, { type: 'uint256' }, { type: 'bytes32' }] as const;

/** The registration intent's `intentData`: `abi.encode(bytes recordData, uint256 beneficiaryId, bytes32
 *  recipientCommitment)`. */
export function encodeRegistrationIntentData(intent: RegistrationIntent): Hex {
  return encodeAbiParameters(REGISTRATION_INTENT_ABI, [
    encodeRegistrationRecord(intent.owner, intent.nameHash, intent.record, intent.xmtpBinding),
    intent.beneficiaryId,
    intent.recipientCommitment,
  ]);
}

export function decodeRegistrationIntentData(intentData: Hex): RegistrationIntent {
  const [recordData, beneficiaryId, recipientCommitment] = decodeAbiParameters(REGISTRATION_INTENT_ABI, intentData);
  return { ...decodeRegistrationRecord(recordData), beneficiaryId, recipientCommitment };
}

/** Mirrors `IRegistrationController.SignedTerms`: operator-signed values that DEFINE the registration
 *  fee and minimum deposit for one name. */
export interface SignedTermsArg {
  fee: bigint;
  minDeposit: bigint;
  nonce: bigint;
  deadline: bigint;
  signature: Hex;
}

/** The registration intent's `proofs`: the authorizations the controller and registries verify but the intent hash does not commit. */
export interface RegistrationProofs {
  /** Owner bootstrap-key signature over the consent digest. */
  consentSig: Hex;
  /** The NameClaim the domain owner signed. */
  domainAuth: DomainAuthArg;
  /** Operator-signed terms; an empty `signature` reads as "no terms" and the immutable schedule applies. */
  signedTerms: SignedTermsArg;
  /** Raw 65-byte secp256k1 signature by the owner's bootstrap key over the canonical EntryPoint v0.8 `userOpHash` of
   *  the binding write (no ERC-191 prefix). Every other field of that operation is a constant the controller rebuilds
   *  (see `xmtp_binding.ts`), and the binding VALUE is in the committed `recordData` — so this is the only part that
   *  can ride the uncommitted `proofs` without giving a relayer anything to swap. `0x` when the record installs no
   *  binding. */
  bindingUserOpSig: Hex;
}

/** The empty `SignedTerms` the terms contract reads as "no signed terms". */
export const EMPTY_SIGNED_TERMS: SignedTermsArg = {
  fee: 0n,
  minDeposit: 0n,
  nonce: 0n,
  deadline: 0n,
  signature: '0x',
};

const SWEEP_SIG_TUPLE = {
  type: 'tuple',
  components: [
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'signature', type: 'bytes' },
  ],
} as const;

const SIGNED_TERMS_TUPLE = {
  type: 'tuple',
  components: [
    { name: 'fee', type: 'uint256' },
    { name: 'minDeposit', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'signature', type: 'bytes' },
  ],
} as const;

const REGISTRATION_PROOFS_ABI = [{ type: 'bytes' }, SWEEP_SIG_TUPLE, SIGNED_TERMS_TUPLE, { type: 'bytes' }] as const;

export function encodeRegistrationProofs(proofs: RegistrationProofs): Hex {
  return encodeAbiParameters(REGISTRATION_PROOFS_ABI, [
    proofs.consentSig,
    proofs.domainAuth,
    proofs.signedTerms ?? EMPTY_SIGNED_TERMS,
    proofs.bindingUserOpSig ?? '0x',
  ]);
}

export function decodeRegistrationProofs(proofs: Hex): RegistrationProofs {
  const [consentSig, domainAuth, signedTerms, bindingUserOpSig] = decodeAbiParameters(REGISTRATION_PROOFS_ABI, proofs);
  return { consentSig, domainAuth, signedTerms, bindingUserOpSig } as RegistrationProofs;
}
