import { Fr } from '@aztec-labs/aztec.js/fields';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { describe, expect, it } from '@jest/globals';

import { labelAccountInstance } from './desired/l2_resources.js';
import { operatorSpendMetadata } from './smoke.js';

describe('smoke', () => {
  it('spends the deposit as the account that the deploy creates for the operator', async () => {
    const secret = Fr.random();
    const salt = Fr.random();
    const { instance } = await labelAccountInstance(secret, salt);

    const metadata = await operatorSpendMetadata({ secret, salt }, TxHash.zero());

    expect(metadata.ownerAddressPreimage.address.toString()).toBe(instance.address.toString());
  });
});
