import { type Address, type Hex, decodeAbiParameters, encodeAbiParameters, keccak256 } from 'viem';

import type { DomainAuthArg } from './account_registry.js';

const INTENT_PAYLOAD_ABI = [{ type: 'bytes' }, { type: 'bytes' }] as const;

export function encodeIntentPayload(intentData: Hex, proofs: Hex): Hex {
  return encodeAbiParameters(INTENT_PAYLOAD_ABI, [intentData, proofs]);
}

export function decodeIntentPayload(payload: Hex): { intentData: Hex; proofs: Hex } {
  const [intentData, proofs] = decodeAbiParameters(INTENT_PAYLOAD_ABI, payload);
  return { intentData, proofs };
}

export function encodeDepositIntentData(recipientCommitment: Hex): Hex {
  return encodeAbiParameters([{ type: 'bytes32' }], [recipientCommitment]);
}

export interface RegistrationRecord {
  nameHash: Hex;
  owner: Address;
  publicKey: { x: bigint; y: bigint };
  l2Address: Hex;
  resolver: Address;
  rollupVersion: bigint;
  beneficiaryId: bigint;
  recipientCommitment: Hex;
  terms: Address;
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
      { name: 'terms', type: 'address' },
    ],
  },
] as const;

export function encodeRegistrationRecord(record: RegistrationRecord): Hex {
  return encodeAbiParameters(REGISTRATION_RECORD_ABI, [record]);
}

export function decodeRegistrationRecord(intentData: Hex): RegistrationRecord {
  const [record] = decodeAbiParameters(REGISTRATION_RECORD_ABI, intentData);
  return record as RegistrationRecord;
}

export interface RegistrationProofs {
  consentSig: Hex;
  domainAuth: DomainAuthArg;
  feeWaiver: DomainAuthArg;
}

export const EMPTY_FEE_WAIVER: DomainAuthArg = { nonce: 0n, deadline: 0n, signature: '0x' };

const NONCED_SIGNATURE_ABI = {
  type: 'tuple',
  components: [
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'signature', type: 'bytes' },
  ],
} as const;

const REGISTRATION_PROOFS_ABI = [{ type: 'bytes' }, NONCED_SIGNATURE_ABI, NONCED_SIGNATURE_ABI] as const;

export function encodeRegistrationProofs(proofs: RegistrationProofs): Hex {
  return encodeAbiParameters(REGISTRATION_PROOFS_ABI, [proofs.consentSig, proofs.domainAuth, proofs.feeWaiver]);
}

export function decodeRegistrationProofs(proofs: Hex): RegistrationProofs {
  const [consentSig, domainAuth, feeWaiver] = decodeAbiParameters(REGISTRATION_PROOFS_ABI, proofs);
  return { consentSig, domainAuth, feeWaiver } as RegistrationProofs;
}

export function registrationConsentDigest(registrationData: Hex, chainId: bigint, registry: Address): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes' }, { type: 'uint256' }, { type: 'address' }],
      [registrationData, chainId, registry],
    ),
  );
}
