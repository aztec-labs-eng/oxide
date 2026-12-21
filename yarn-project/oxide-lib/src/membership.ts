// The public data membership check. The other membership checks are in `oxide-lib-tee/src/membership.ts`, which this
// module re-exports from its copy in `./tee/`. The enclave does not use this code, so a change here does not change the enclave PCR0.
import type { Fr } from '@aztec-labs/aztec.js/fields';
import { DomainSeparator } from '@aztec-labs/constants';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import type { PublicDataWitness } from '@aztec-labs/stdlib/trees';

import type { Constrained } from './tee/constrained.js';
import { makeHasher, verifyMembership } from './tee/membership.js';

export * from './tee/membership.js';

const publicDataMerkleHash = makeHasher(DomainSeparator.PUBLIC_DATA_MERKLE);

export async function verifyPublicDataMembership(
  witness: PublicDataWitness,
  expectedRoot: Constrained<Fr>,
): Promise<void> {
  const leafHash = await poseidon2Hash(witness.leafPreimage.toHashInputs());
  await verifyMembership(
    leafHash,
    witness.withoutPreimage(),
    expectedRoot,
    `public data leaf at slot ${witness.leafPreimage.leaf.slot}`,
    publicDataMerkleHash,
  );
}
