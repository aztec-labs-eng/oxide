import { type Address, type Hex, decodeAbiParameters, encodeAbiParameters } from 'viem';

import type { DomainAuthArg, UserArg } from './account_registry.js';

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

/** The `recordData` codec: `abi.encode(address owner, AccountRegistry.User user)` — the identity slice the registry
 *  decodes in `registerUser` and the exact bytes the owner's consent signature covers
 *  (`keccak256(recordData, chainId, registryAddress)`). The record's `resolver` field is ignored by the registry,
 *  which stamps the latest resolution module; leave it zero. */
const USER_RECORD_ABI = [
  { name: 'owner', type: 'address' },
  {
    name: 'user',
    type: 'tuple',
    components: [
      { name: 'nameHash', type: 'bytes32' },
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
      {
        name: 'bn254Key',
        type: 'tuple',
        components: [
          { name: 'xIm', type: 'uint256' },
          { name: 'xRe', type: 'uint256' },
          { name: 'yIm', type: 'uint256' },
          { name: 'yRe', type: 'uint256' },
        ],
      },
      { name: 'resolverOperator', type: 'address' },
      { name: 'resolver', type: 'address' },
    ],
  },
] as const;

export function encodeUserRecord(owner: Address, user: UserArg): Hex {
  return encodeAbiParameters(USER_RECORD_ABI, [owner, user]);
}

export function decodeUserRecord(recordData: Hex): { owner: Address; user: UserArg } {
  const [owner, user] = decodeAbiParameters(USER_RECORD_ABI, recordData);
  return { owner, user: user as UserArg };
}

/** The full registration intent a registration SIPA commits to: the identity record plus the payment routing only
 *  `RegistrationController` reads (`beneficiaryId` selects the allowlisted fee funder, `recipientCommitment` is the
 *  L2 recipient the deposit remainder bridges to). */
export interface RegistrationIntent {
  owner: Address;
  user: UserArg;
  beneficiaryId: bigint;
  recipientCommitment: Hex;
}

const REGISTRATION_INTENT_ABI = [{ type: 'bytes' }, { type: 'uint256' }, { type: 'bytes32' }] as const;

/** The registration intent's `intentData`: `abi.encode(bytes recordData, uint256 beneficiaryId, bytes32
 *  recipientCommitment)`. */
export function encodeRegistrationIntentData(intent: RegistrationIntent): Hex {
  return encodeAbiParameters(REGISTRATION_INTENT_ABI, [
    encodeUserRecord(intent.owner, intent.user),
    intent.beneficiaryId,
    intent.recipientCommitment,
  ]);
}

export function decodeRegistrationIntentData(intentData: Hex): RegistrationIntent {
  const [recordData, beneficiaryId, recipientCommitment] = decodeAbiParameters(REGISTRATION_INTENT_ABI, intentData);
  return { ...decodeUserRecord(recordData), beneficiaryId, recipientCommitment };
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

/** The registration intent's `proofs`: the authorizations the registry verifies but the intent hash does not commit. */
export interface RegistrationProofs {
  /** Owner bootstrap-key signature over the consent digest. */
  consentSig: Hex;
  /** The NameClaim the domain owner signed. */
  domainAuth: DomainAuthArg;
  /** Operator-signed terms; an empty `signature` reads as "no terms" and the immutable schedule applies. */
  signedTerms: SignedTermsArg;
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
