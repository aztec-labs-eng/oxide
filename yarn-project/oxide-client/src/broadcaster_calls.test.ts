import { AztecAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';

import { expect, test } from '@jest/globals';

import { type SipaNoteReader, fetchSipaNotes } from './broadcaster_calls.js';

test('note discovery retains the full registration intent hash across pages', async () => {
  const recipient = AztecAddress.fromStringUnsafe('0x0000000000000000000000000000000000000000000000000000000000000001');
  const hi = (1n << 128n) - 1n;
  const lo = 0x1234n;
  const pages: number[] = [];
  const broadcaster: SipaNoteReader = {
    methods: {
      ['get_sipa_notes']: (address, offset) => {
        expect(address).toEqual(recipient);
        pages.push(offset);
        return {
          simulate: () =>
            Promise.resolve({
              result: {
                len: offset === 0 ? 10 : 1,
                storage: Array.from({ length: offset === 0 ? 10 : 1 }, () => ({
                  ['shared_secret_salt']: new Fr(3n),
                  resweepable: Fr.ZERO,
                  ['intent_hash_hi']: new Fr(hi),
                  ['intent_hash_lo']: new Fr(lo),
                })),
              },
            }),
        } as ContractFunctionInteraction;
      },
    },
  };
  const notes = await fetchSipaNotes(broadcaster, recipient);
  expect(pages).toEqual([0, 10]);
  expect(notes).toHaveLength(11);
  for (const note of notes) {
    expect(note).toEqual({
      sharedSecretSalt: new Fr(3n),
      resweepable: false,
      intentHash: '0xffffffffffffffffffffffffffffffff00000000000000000000000000001234',
    });
  }
});
