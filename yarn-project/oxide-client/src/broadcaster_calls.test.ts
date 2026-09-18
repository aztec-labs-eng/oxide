import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';

import {
  L1OperationCondition,
  type L1OperationPairBroadcaster,
  type SipaBroadcaster,
} from '@oxide/oxide-lib/l1_operation_calldata.js';

import { expect, jest, test } from '@jest/globals';

import {
  type SipaNoteReader,
  broadcastL1OperationPair,
  broadcastLegacyL1Operation,
  broadcastLegacySipa,
  broadcastSipa,
  fetchSipaNotes,
} from './broadcaster_calls.js';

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

test('paired broadcasts preserve both operations and reject an oversized member before constructing a call', () => {
  const build = jest.fn<L1OperationPairBroadcaster['methods']['broadcast_l1_operation_pair_2k']>();
  const broadcaster = { methods: { ['broadcast_l1_operation_pair_2k']: build } };
  const withdrawal = {
    target: EthAddress.random(),
    payoutToken: EthAddress.random(),
    condition: L1OperationCondition.messageInOutbox(),
    calldata: Buffer.alloc(67 * 31, 0xab),
  };
  const swap = {
    target: EthAddress.random(),
    payoutToken: withdrawal.payoutToken,
    condition: L1OperationCondition.balance(withdrawal.payoutToken, EthAddress.random()),
    calldata: Buffer.from('1234', 'hex'),
  };
  broadcastL1OperationPair(broadcaster, [withdrawal, swap]);
  expect(build.mock.calls[0][0]).toEqual([withdrawal.target, swap.target]);
  expect(build.mock.calls[0][2]).toEqual([67 * 31, 2]);
  expect(build.mock.calls[0][3].map(fields => fields.length)).toEqual([67, 67]);
  expect(build.mock.calls[0][4]).toEqual([withdrawal.condition, swap.condition]);
  expect(() =>
    broadcastL1OperationPair(broadcaster, [withdrawal, { ...swap, calldata: Buffer.alloc(67 * 31 + 1) }]),
  ).toThrow('capacity');
  expect(build).toHaveBeenCalledTimes(1);
});

test('legacy broadcasts omit conditions while retaining calldata and note identity', () => {
  const call = jest.fn((..._args: unknown[]) => ({}) as ContractFunctionInteraction);
  const broadcaster = {
    methods: { ['broadcast_sipa']: call, ['broadcast_l1_operation_2k']: call },
  } as unknown as SipaBroadcaster & import('@oxide/oxide-lib/l1_operation_calldata.js').L1OperationBroadcaster;
  const note = {
    recipient: AztecAddress.fromStringUnsafe(`0x${'0'.repeat(63)}1`),
    sharedSecretSalt: new Fr(2n),
    resweepable: false,
    intentHash: `0x${'11'.repeat(32)}` as `0x${string}`,
  };
  const operation = {
    target: EthAddress.ZERO,
    payoutToken: EthAddress.ZERO,
    calldata: Buffer.from('1234', 'hex'),
    condition: L1OperationCondition.balance(EthAddress.ZERO, EthAddress.ZERO),
  };
  broadcastLegacySipa(broadcaster, note, operation);
  expect(call.mock.calls[0]).toHaveLength(9);
  expect(call.mock.calls[0].slice(0, 3)).toEqual([note.recipient, note.sharedSecretSalt, false]);
  broadcastLegacyL1Operation(broadcaster, operation);
  expect(call.mock.calls[1]).toHaveLength(4);
  broadcastSipa(broadcaster, note, operation);
  expect(call.mock.calls[2]).toHaveLength(10);
});
