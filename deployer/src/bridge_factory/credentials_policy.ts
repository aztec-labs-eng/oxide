import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';

import type { PolicyRequirements } from './parse_bridge_factory_seed.js';

// The encodings of a policy that the Noir contracts compute: its ID and its scope in `zkpassport_credentials_contract`,
// and its requirements in the schema of `zkpassport_policy_evaluator_contract`. The Noir tests have the same fixed
// values as the tests of this module.

const policyIdSeparator = sha256ToField([Buffer.from('ZKPASSPORT_CREDENTIALS::POLICY_ID')]);

// The ID of the policy that `creator` creates with `salt`: the low 128 bits of a hash of the two.
export async function computePolicyId(creator: string, salt: string): Promise<bigint> {
  const hash = await poseidon2Hash([policyIdSeparator, AztecAddress.fromStringUnsafe(creator).toField(), new Fr(BigInt(salt))]);
  return hash.toBigInt() & (2n ** 128n - 1n);
}

// The hash of the scope of a policy, as a proof carries it. The scope is the ID as 32 bytes of hex.
export function policyScopeHash(policyId: bigint): Fr {
  return sha256ToField([Buffer.from(`0x${policyId.toString(16).padStart(64, '0')}`)]);
}

const requirementWords = 32;
const codesPerWord = 5;
export const maxCountries = (requirementWords - 1) * codesPerWord;

const sanctions = { none: 0, normal: 1, strict: 2 } as const;
const faceMatch = { none: 0, regular: 1, strict: 2 } as const;
const methods = { chip: 2, aadhaar: 4 } as const;

// The requirements as `create_policy` takes them. The first word is a header of one byte for each value, from the
// lowest. The other words hold the country codes of 24 bits, the included ones first.
export function packRequirements(requirements: PolicyRequirements): bigint[] {
  const { includedCountries, excludedCountries } = requirements;
  const header = [
    requirements.minimumAge,
    sanctions[requirements.sanctions],
    faceMatch[requirements.faceMatch],
    requirements.methods.reduce((mask, method) => mask | methods[method], 0),
    includedCountries.length,
    excludedCountries.length,
  ];
  const words = Array<bigint>(requirementWords).fill(0n);
  header.forEach((value, index) => (words[0]! |= BigInt(value) << BigInt(8 * index)));
  [...includedCountries, ...excludedCountries].forEach((country, index) => {
    const code = BigInt(`0x${Buffer.from(country).toString('hex')}`);
    words[1 + Math.floor(index / codesPerWord)]! |= code << BigInt(24 * (index % codesPerWord));
  });
  return words;
}
