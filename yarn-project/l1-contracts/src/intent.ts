import { type Address, type Hex, decodeAbiParameters, encodeAbiParameters, keccak256, toHex, zeroHash } from 'viem';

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

/** The `recordData` codec: `abi.encode(address owner, bytes32 nameHash, AccountMetadataRegistry.UserRecord record)` — the
 *  slice the controller decodes to claim the name and write the record, and the exact bytes the owner's consent
 *  signature covers (`keccak256(recordData, chainId, accountMetadataRegistry)`). */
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
] as const;

export function encodeRegistrationRecord(owner: Address, nameHash: Hex, record: UserRecordArg): Hex {
  return encodeAbiParameters(REGISTRATION_RECORD_ABI, [owner, nameHash, record]);
}

export function decodeRegistrationRecord(recordData: Hex): { owner: Address; nameHash: Hex; record: UserRecordArg } {
  const [owner, nameHash, record] = decodeAbiParameters(REGISTRATION_RECORD_ABI, recordData);
  return { owner, nameHash, record: record as UserRecordArg };
}

/** The full registration intent a registration SIPA commits to: the registration record plus the payment routing only
 *  `RegistrationController` reads (`beneficiaryId` selects the allowlisted fee funder, `recipientCommitment` is the
 *  L2 recipient the deposit remainder bridges to, `termsCommitment` pins the operator-signed terms the sweep must
 *  present — `NO_TERMS_COMMITMENT` commits to the default schedule and rejects any presented terms). */
export interface RegistrationIntent {
  owner: Address;
  nameHash: Hex;
  record: UserRecordArg;
  beneficiaryId: bigint;
  recipientCommitment: Hex;
  termsCommitment: Hex;
}

const REGISTRATION_INTENT_ABI = [
  { type: 'bytes' },
  { type: 'uint256' },
  { type: 'bytes32' },
  { type: 'bytes32' },
] as const;

/** The registration intent's `intentData`: `abi.encode(bytes recordData, uint256 beneficiaryId, bytes32
 *  recipientCommitment, bytes32 termsCommitment)`. */
export function encodeRegistrationIntentData(intent: RegistrationIntent): Hex {
  return encodeAbiParameters(REGISTRATION_INTENT_ABI, [
    encodeRegistrationRecord(intent.owner, intent.nameHash, intent.record),
    intent.beneficiaryId,
    intent.recipientCommitment,
    intent.termsCommitment,
  ]);
}

export function decodeRegistrationIntentData(intentData: Hex): RegistrationIntent {
  const [recordData, beneficiaryId, recipientCommitment, termsCommitment] = decodeAbiParameters(
    REGISTRATION_INTENT_ABI,
    intentData,
  );
  return { ...decodeRegistrationRecord(recordData), beneficiaryId, recipientCommitment, termsCommitment };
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

/** The registration intent's `proofs`: the sweep-time authorizations. */
export interface RegistrationProofs {
  /** Owner bootstrap-key signature over the consent digest. */
  consentSig: Hex;
  /** The NameClaim the domain owner signed. */
  domainAuth: DomainAuthArg;
  /** Operator-signed terms; must hash to the intent's `termsCommitment` (`EMPTY_SIGNED_TERMS` when the intent
   *  commits to `NO_TERMS_COMMITMENT`). */
  signedTerms: SignedTermsArg;
}

/** The empty `SignedTerms` a no-terms sweep presents; only valid for an intent committed to `NO_TERMS_COMMITMENT`. */
export const EMPTY_SIGNED_TERMS: SignedTermsArg = {
  fee: 0n,
  minDeposit: 0n,
  nonce: 0n,
  deadline: 0n,
  signature: '0x',
};

/** The `termsCommitment` selecting the default schedule: no operator-signed terms apply, and none are accepted. */
export const NO_TERMS_COMMITMENT: Hex = zeroHash;

const SIGNED_TERMS_TYPEHASH = keccak256(
  toHex('SignedTerms(bytes32 nameHash,address owner,uint256 fee,uint256 minDeposit,uint256 nonce,uint256 deadline)'),
);

/** Mirrors the commitment `RegistrationController` matches: the intent's commitment to operator-signed terms is the
 *  terms' EIP-712 struct hash over `(nameHash, owner, fee, minDeposit, nonce, deadline)`. Throws on unsigned terms —
 *  committing to them would fund a SIPA no sweep can register; select the default schedule with
 *  `NO_TERMS_COMMITMENT` instead. */
export function hashSignedTerms(nameHash: Hex, owner: Address, terms: SignedTermsArg): Hex {
  if (terms.signature === '0x') {
    throw new Error('Cannot commit to unsigned terms; use NO_TERMS_COMMITMENT for the default schedule.');
  }
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
      ],
      [SIGNED_TERMS_TYPEHASH, nameHash, owner, terms.fee, terms.minDeposit, terms.nonce, terms.deadline],
    ),
  );
}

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

const REGISTRATION_PROOFS_ABI = [{ type: 'bytes' }, SWEEP_SIG_TUPLE, SIGNED_TERMS_TUPLE] as const;

export function encodeRegistrationProofs(proofs: RegistrationProofs): Hex {
  return encodeAbiParameters(REGISTRATION_PROOFS_ABI, [
    proofs.consentSig,
    proofs.domainAuth,
    proofs.signedTerms ?? EMPTY_SIGNED_TERMS,
  ]);
}

export function decodeRegistrationProofs(proofs: Hex): RegistrationProofs {
  const [consentSig, domainAuth, signedTerms] = decodeAbiParameters(REGISTRATION_PROOFS_ABI, proofs);
  return { consentSig, domainAuth, signedTerms } as RegistrationProofs;
}
