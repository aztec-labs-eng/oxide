import { Fr } from '@aztec/aztec.js/fields';
import { FunctionSelector } from '@aztec/stdlib/abi';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { computeContractAddressFromInstance, computeInitializationHashFromEncodedArgs } from '@aztec/stdlib/contract';
import { PublicKeys } from '@aztec/stdlib/keys';

import type { ClaimFpcRecord } from '@oxide/deploy-lib/resolver_state.js';

import { keccak256, stringToHex } from 'viem';

const CONSTRUCTOR_SIGNATURE = 'constructor(Field)';

const HEX32 = /^0x[0-9a-fA-F]{1,64}$/;
const HEX20 = /^0x[0-9a-fA-F]{40}$/;

export interface ClaimFpcBinding {
  chainId: string;
  accountRegistry: string;
  accountFactory: string;
  accountFactoryImplementation: string;
  domainOwner: string;
}

export const CLAIM_FPC_BINDING_FIELDS: readonly (keyof ClaimFpcBinding)[] = [
  'chainId',
  'accountRegistry',
  'accountFactory',
  'accountFactoryImplementation',
  'domainOwner',
];

function canonical(binding: ClaimFpcBinding): string {
  return CLAIM_FPC_BINDING_FIELDS.map(f => binding[f].trim().toLowerCase()).join('|');
}

export function bindingFingerprint(binding: ClaimFpcBinding): string {
  return keccak256(stringToHex(`oxide.claim-fpc.binding.v1|${canonical(binding)}`));
}

export function saltFor(fingerprint: string, epoch: number): Fr {
  const digest = keccak256(stringToHex(`oxide.claim-fpc.salt.v1|${fingerprint}|${epoch}`));
  return Fr.fromBufferReduce(Buffer.from(digest.slice(2), 'hex'));
}

export async function deriveBeneficiary(classId: string, passwordHash: string, salt: Fr): Promise<string> {
  const initializationHash = await computeInitializationHashFromEncodedArgs(
    await FunctionSelector.fromSignature(CONSTRUCTOR_SIGNATURE),
    [Fr.fromHexString(passwordHash)],
  );
  const address = await computeContractAddressFromInstance({
    version: 2,
    originalContractClassId: Fr.fromHexString(classId),
    initializationHash,
    immutablesHash: Fr.ZERO,
    publicKeys: PublicKeys.default(),
    salt,
    deployer: AztecAddress.ZERO,
  });
  return address.toString();
}

export interface ClaimFpcInputs {
  classId?: string;
  passwordHash?: string;
  salt?: string;
}

export type ClaimFpcDecision =
  | { action: 'mint'; record: ClaimFpcRecord }
  | { action: 'reuse'; record: ClaimFpcRecord }
  | { action: 'rotate'; record: ClaimFpcRecord; moved: string[] };

export function validateClaimFpcInputs(inputs: ClaimFpcInputs): void {
  if (inputs.classId !== undefined && !HEX32.test(inputs.classId)) {
    throw new Error('claim-fpc class id must be a 0x-prefixed hex contract class id of at most 32 bytes.');
  }
  if (inputs.passwordHash !== undefined && !HEX32.test(inputs.passwordHash)) {
    throw new Error('claim-fpc password hash must be a 0x-prefixed hex field element of at most 32 bytes.');
  }
  if (inputs.salt !== undefined && !HEX32.test(inputs.salt)) {
    throw new Error('claim-fpc salt must be a 0x-prefixed hex field element of at most 32 bytes.');
  }
}

export function validateBinding(binding: ClaimFpcBinding): void {
  if (!/^[0-9]+$/.test(binding.chainId)) {
    throw new Error(`claim-fpc binding: chainId '${binding.chainId}' is not numeric.`);
  }
  for (const field of CLAIM_FPC_BINDING_FIELDS) {
    if (field === 'chainId') {
      continue;
    }
    const value = binding[field];
    if (!HEX20.test(value)) {
      throw new Error(`claim-fpc binding: ${field} '${value}' is not a 20-byte 0x address.`);
    }
    if (BigInt(value) === 0n) {
      throw new Error(
        `claim-fpc binding: ${field} is the zero address. ClaimFPC binds it immutably, so a zero here ` +
          `would weld a dead address into a config that cannot be fixed in place. On a profile that ` +
          `deploys no account abstraction, seed resolver/account-factory before the resolver deploy.`,
      );
    }
  }
}

function movedFields(recorded: ClaimFpcRecord, binding: ClaimFpcBinding, inputs: ClaimFpcInputs): string[] {
  const moved: string[] = [];
  const live = bindingFingerprint(binding);
  if (live !== recorded.bindingFingerprint) {
    for (const field of CLAIM_FPC_BINDING_FIELDS) {
      const before = recorded.binding[field];
      if (before === undefined || before.toLowerCase() !== binding[field].toLowerCase()) {
        moved.push(`${field} ${before ?? '(unrecorded)'} -> ${binding[field]}`);
      }
    }
    if (moved.length === 0) {
      moved.push(`bindingFingerprint ${recorded.bindingFingerprint} -> ${live}`);
    }
  }
  if (inputs.classId && !sameField(inputs.classId, recorded.classId)) {
    moved.push(`classId ${recorded.classId} -> ${inputs.classId}`);
  }
  if (inputs.passwordHash && !sameField(inputs.passwordHash, recorded.passwordHash)) {
    moved.push('passwordHash (changed)');
  }
  if (inputs.salt && !sameField(inputs.salt, recorded.salt)) {
    moved.push(`salt ${recorded.salt} -> ${inputs.salt}`);
  }
  return moved;
}

function sameField(a: string, b: string): boolean {
  return Fr.fromHexString(a).equals(Fr.fromHexString(b));
}

export async function resolveClaimFpc(opts: {
  existing?: ClaimFpcRecord;
  inputs: ClaimFpcInputs;
  binding: ClaimFpcBinding;
  rotate: boolean;
  env: string;
}): Promise<ClaimFpcDecision> {
  const { existing, inputs, binding, rotate, env } = opts;
  validateClaimFpcInputs(inputs);
  validateBinding(binding);
  const fingerprint = bindingFingerprint(binding);

  if (!existing) {
    if (!inputs.classId || !inputs.passwordHash) {
      throw new Error(
        `'${env}' has no ClaimFPC block yet — seed resolver/claim-fpc-class-id and ` +
          `resolver/claim-fpc-password-hash. Both come from the zkmoney side: the class id from a ` +
          `claim_fpc build on the pinned aztec toolchain, the hash from that tier's configure password.`,
      );
    }
    return { action: 'mint', record: await mint(inputs, binding, fingerprint, 0) };
  }

  const moved = movedFields(existing, binding, inputs);
  if (moved.length === 0 && !rotate) {
    return { action: 'reuse', record: existing };
  }
  if (!rotate) {
    throw new Error(
      `ClaimFPC beneficiary ${existing.beneficiary} on '${env}' cannot be reused: ${moved.join(', ')}. ` +
        `Its configure is one-shot, so the live instance can never be rebound, and both ` +
        `OxidePortal.FPC_FUNDER and FPCFunder.L2_BENEFICIARY are immutable, so the pairing cannot be ` +
        `fixed after a broadcast. ${rotationInstruction(existing)}`,
    );
  }
  const record = await mint(
    {
      ...inputs,
      classId: inputs.classId ?? existing.classId,
      passwordHash: inputs.passwordHash ?? existing.passwordHash,
    },
    binding,
    fingerprint,
    existing.epoch + 1,
  );
  if (record.beneficiary === existing.beneficiary) {
    throw new Error(
      `--rotate-claim-fpc would re-derive the same beneficiary ${existing.beneficiary} on '${env}'. ` +
        rotationInstruction(existing),
    );
  }
  return { action: 'rotate', record, moved: moved.length > 0 ? moved : ['deliberate rotation'] };
}

function rotationInstruction(existing: ClaimFpcRecord): string {
  return existing.saltSource === 'seeded'
    ? `The salt is still zkmoney's, so a fresh address is theirs to mint: they bump CLAIM_FPC_SALT and ` +
        `re-share it, you re-seed resolver/claim-fpc-salt, then pass --rotate-claim-fpc.`
    : `Pass --rotate-claim-fpc to mint a fresh salt and beneficiary — zkmoney must then deploy a new ` +
        `ClaimFPC at the new address before it can configure.`;
}

async function mint(
  inputs: ClaimFpcInputs,
  binding: ClaimFpcBinding,
  bindingFingerprintValue: string,
  epoch: number,
): Promise<ClaimFpcRecord> {
  const classId = inputs.classId!;
  const passwordHash = inputs.passwordHash!;
  const seeded = inputs.salt !== undefined;
  const salt = seeded ? Fr.fromHexString(inputs.salt!) : saltFor(bindingFingerprintValue, epoch);
  return {
    classId,
    passwordHash,
    salt: salt.toString(),
    saltSource: seeded ? 'seeded' : 'derived',
    beneficiary: await deriveBeneficiary(classId, passwordHash, salt),
    epoch,
    bindingFingerprint: bindingFingerprintValue,
    binding,
  };
}
