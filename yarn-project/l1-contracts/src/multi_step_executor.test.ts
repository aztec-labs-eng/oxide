import { describe, expect, test } from '@jest/globals';
import { toFunctionSelector } from 'viem';

import { CurveAdapterAbi } from './artifacts.js';
import {
  ALL_BALANCE,
  type MultiStepPayload,
  adapterStep,
  decodeMultiStepPayload,
  encodeMultiStepPayload,
  uniswapV3Path,
} from './multi_step_executor.js';

const PAYLOAD: MultiStepPayload = {
  relayerTip: 3n,
  recoveryCommitment: `0x${'22'.repeat(32)}`,
  transfers: [
    { amount: 7n, recipient: '0x1111111111111111111111111111111111111111' },
    { amount: ALL_BALANCE, recipient: '0x3333333333333333333333333333333333333333' },
  ],
  steps: [{ target: '0x4444444444444444444444444444444444444444', data: '0xabcdef' }],
};
// `cast abi-encode "f((uint256,bytes32,(uint256,address)[],(address,bytes)[]))"` of PAYLOAD: the bytes that
// `abi.decode(_userPayload, (UserPayload))` reads.
const PAYLOAD_HEX =
  '0000000000000000000000000000000000000000000000000000000000000020' +
  '0000000000000000000000000000000000000000000000000000000000000003' +
  '2222222222222222222222222222222222222222222222222222222222222222' +
  '0000000000000000000000000000000000000000000000000000000000000080' +
  '0000000000000000000000000000000000000000000000000000000000000120' +
  '0000000000000000000000000000000000000000000000000000000000000002' +
  '0000000000000000000000000000000000000000000000000000000000000007' +
  '0000000000000000000000001111111111111111111111111111111111111111' +
  'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' +
  '0000000000000000000000003333333333333333333333333333333333333333' +
  '0000000000000000000000000000000000000000000000000000000000000001' +
  '0000000000000000000000000000000000000000000000000000000000000020' +
  '0000000000000000000000004444444444444444444444444444444444444444' +
  '0000000000000000000000000000000000000000000000000000000000000040' +
  '0000000000000000000000000000000000000000000000000000000000000003' +
  'abcdef0000000000000000000000000000000000000000000000000000000000';

describe('multi-step executor payload', () => {
  test('encodes the user payload as the executor decodes it', () => {
    expect(encodeMultiStepPayload(PAYLOAD).toString('hex')).toBe(PAYLOAD_HEX);
  });

  test('round-trips the user payload', () => {
    expect(decodeMultiStepPayload(Buffer.from(PAYLOAD_HEX, 'hex'))).toEqual(PAYLOAD);
  });

  test('rejects a payload with trailing bytes', () => {
    expect(() => decodeMultiStepPayload(Buffer.from(PAYLOAD_HEX + '00', 'hex'))).toThrow(/canonical/);
  });

  test('rejects payloads that the executor rejects', () => {
    const last = PAYLOAD.transfers[1];
    expect(() => encodeMultiStepPayload({ ...PAYLOAD, transfers: [] })).toThrow(/at least one transfer/);
    expect(() => encodeMultiStepPayload({ ...PAYLOAD, transfers: [{ ...last, amount: 1n }] })).toThrow(/ALL_BALANCE/);
    expect(() => encodeMultiStepPayload({ ...PAYLOAD, transfers: [last, last] })).toThrow(/ALL_BALANCE/);
    expect(() =>
      encodeMultiStepPayload({
        ...PAYLOAD,
        transfers: [{ ...last, recipient: '0x0000000000000000000000000000000000000000' }],
      }),
    ).toThrow(/must not be zero/);
    expect(() => encodeMultiStepPayload({ ...PAYLOAD, recoveryCommitment: `0x${'00'.repeat(32)}` })).toThrow(/nonzero/);
  });
});

describe('uniswap v3 path', () => {
  test('packs the tokens and the 3-byte fees', () => {
    expect(
      uniswapV3Path(
        ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'],
        [500],
      ),
    ).toBe('0x11111111111111111111111111111111111111110001f42222222222222222222222222222222222222222');
  });

  test('rejects a fee count that does not match the tokens', () => {
    expect(() => uniswapV3Path(['0x1111111111111111111111111111111111111111'], [500])).toThrow(/one token more/);
  });
});

describe('adapter step', () => {
  test('calls the adapter function with the given arguments', () => {
    const adapter = '0x1111111111111111111111111111111111111111';
    const pool = '0x2222222222222222222222222222222222222222';
    const recipient = '0x3333333333333333333333333333333333333333';

    const step = adapterStep(adapter, CurveAdapterAbi, 'curveExchange', [pool, 0n, 2n, ALL_BALANCE, 5n, recipient]);

    expect(step.target).toBe(adapter);
    expect(step.data).toBe(
      toFunctionSelector('curveExchange(address,int128,int128,uint256,uint256,address)') +
        pool.slice(2).padStart(64, '0') +
        '0'.repeat(64) +
        '2'.padStart(64, '0') +
        'f'.repeat(64) +
        '5'.padStart(64, '0') +
        recipient.slice(2).padStart(64, '0'),
    );
  });
});
