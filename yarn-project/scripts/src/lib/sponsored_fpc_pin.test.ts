import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { getContractInstanceFromInstantiationParams } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';

import { describe, expect, it } from '@jest/globals';

import sponsoredFpcJson from '../../artifacts/sponsored_fpc_5.0.1.json' with { type: 'json' };
import { DEFAULT_TESTNET_SPONSORED_FPC, PINNED_SPONSORED_FPC_SALT } from './env.js';

// If this fails after an @aztec/* bump, re-derive the address, and update the pin.
describe('pinned SponsoredFPC', () => {
  it('derives DEFAULT_TESTNET_SPONSORED_FPC from the pinned artifact at the pinned salt', async () => {
    const artifact = loadContractArtifact(sponsoredFpcJson as NoirCompiledContract);
    const instance = await getContractInstanceFromInstantiationParams(artifact, {
      salt: new Fr(PINNED_SPONSORED_FPC_SALT),
    });
    expect(instance.address.toString()).toBe(DEFAULT_TESTNET_SPONSORED_FPC);
  });
});
