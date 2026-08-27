import { type Address, type Hex, decodeAbiParameters, encodeAbiParameters } from 'viem';

import type { DomainAuthArg } from './account_registry.js';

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

/** The registration record a registration SIPA commits to, matching `AccountRegistry.RegistrationRecord` field order. */
export interface RegistrationRecord {
  nameHash: Hex;
  owner: Address;
  publicKey: { x: bigint; y: bigint };
  l2Address: Hex;
  resolver: Address;
  rollupVersion: bigint;
  beneficiaryId: bigint;
  recipientCommitment: Hex;
}

const REGISTRATION_RECORD_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'nameHash', type: 'bytes32' },
      { name: 'owner', type: 'address' },
      {
        name: 'publicKey',
        type: 'tuple',
        components: [
          { name: 'x', type: 'uint256' },
          { name: 'y', type: 'uint256' },
        ],
      },
      { name: 'l2Address', type: 'bytes32' },
      { name: 'resolver', type: 'address' },
      { name: 'rollupVersion', type: 'uint256' },
      { name: 'beneficiaryId', type: 'uint256' },
      { name: 'recipientCommitment', type: 'bytes32' },
    ],
  },
] as const;

/** The registration intent's `intentData`: `abi.encode(RegistrationRecord)`; the registry writes the record and
 *  RegistrationController reads its routing fields (beneficiary, remainder recipient). */
export function encodeRegistrationRecord(record: RegistrationRecord): Hex {
  return encodeAbiParameters(REGISTRATION_RECORD_ABI, [record]);
}

export function decodeRegistrationRecord(intentData: Hex): RegistrationRecord {
  const [record] = decodeAbiParameters(REGISTRATION_RECORD_ABI, intentData);
  return record as RegistrationRecord;
}

/** The registration intent's `proofs`: the authorizations the registry verifies but the intent hash does not commit. */
export interface RegistrationProofs {
  /** Owner bootstrap-key signature over the consent digest. */
  consentSig: Hex;
  /** The NameClaim the domain owner signed. */
  domainAuth: DomainAuthArg;
  /** Operator fee waiver; an empty `signature` reads as "no waiver" and the registration pays the fee. */
  feeWaiver: DomainAuthArg;
}

/** The empty `FeeWaiver` the registry reads as "no waiver". */
export const EMPTY_FEE_WAIVER: DomainAuthArg = { nonce: 0n, deadline: 0n, signature: '0x' };

const SWEEP_SIG_TUPLE = {
  type: 'tuple',
  components: [
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'signature', type: 'bytes' },
  ],
} as const;

const REGISTRATION_PROOFS_ABI = [{ type: 'bytes' }, SWEEP_SIG_TUPLE, SWEEP_SIG_TUPLE] as const;

export function encodeRegistrationProofs(proofs: RegistrationProofs): Hex {
  return encodeAbiParameters(REGISTRATION_PROOFS_ABI, [
    proofs.consentSig,
    proofs.domainAuth,
    proofs.feeWaiver ?? EMPTY_FEE_WAIVER,
  ]);
}

export function decodeRegistrationProofs(proofs: Hex): RegistrationProofs {
  const [consentSig, domainAuth, feeWaiver] = decodeAbiParameters(REGISTRATION_PROOFS_ABI, proofs);
  return { consentSig, domainAuth, feeWaiver } as RegistrationProofs;
}
