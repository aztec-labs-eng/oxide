import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';

import { L1OperationCondition, type SipaBroadcaster } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { expect, jest, test } from '@jest/globals';

import { type SipaNoteReader, broadcastSipa, fetchSipaNotes } from './broadcaster_calls.js';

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

test('SIPA broadcasts accept the full 4k tier and reject the next byte before building a call', () => {
  const build = jest.fn<SipaBroadcaster['methods']['broadcast_sipa']>();
  const broadcaster = { methods: { ['broadcast_sipa']: build } };
  const note = {
    recipient: AztecAddress.ZERO,
    sharedSecretSalt: Fr.ONE,
    resweepable: false,
    intentHash: `0x${'ff'.repeat(32)}` as const,
  };
  const operation = {
    target: EthAddress.ZERO,
    payoutToken: EthAddress.ZERO,
    condition: L1OperationCondition.immediate(),
    calldata: Buffer.alloc(133 * 31, 0xab),
  };
  broadcastSipa(broadcaster, note, operation);
  expect(build).toHaveBeenCalledTimes(1);
  expect(build.mock.calls[0][7]).toBe(133 * 31);
  expect(build.mock.calls[0][8]).toHaveLength(133);
  expect(() => broadcastSipa(broadcaster, note, { ...operation, calldata: Buffer.alloc(133 * 31 + 1) })).toThrow(
    'over the 133-field capacity',
  );
  expect(build).toHaveBeenCalledTimes(1);
});
