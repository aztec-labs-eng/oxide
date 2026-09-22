import { describe, expect, test } from '@jest/globals';
import { type Hex, concat, encodeAbiParameters, encodeErrorResult, parseAbiParameters } from 'viem';
import { offchainLookupAbiItem } from 'viem/utils';

import { decodeOffchainLookup, encodeCcipCallback } from './sipa_resolver.js';

const SENDER = '0x1111111111111111111111111111111111111111';
const URLS = ['https://gateway.example/{sender}/{data}.json'];
const CALL_DATA = '0xdeadbeef' as Hex;
// resolveWithProof(bytes,bytes) selector.
const CALLBACK_FUNCTION = '0xf4d4d2f8' as Hex;
const EXTRA_DATA = '0x0102' as Hex;
const RESPONSE = '0xa1b2c3' as Hex;

describe('EIP-3668 split helpers', () => {
  const revertData = encodeErrorResult({
    abi: [offchainLookupAbiItem],
    errorName: 'OffchainLookup',
    args: [SENDER, URLS, CALL_DATA, CALLBACK_FUNCTION, EXTRA_DATA],
  });

  test('decodeOffchainLookup round-trips an encoded revert', () => {
    expect(decodeOffchainLookup(revertData)).toEqual({
      sender: SENDER,
      urls: URLS,
      callData: CALL_DATA,
      callbackFunction: CALLBACK_FUNCTION,
      extraData: EXTRA_DATA,
    });
  });

  test('encodeCcipCallback prefixes the selector to abi.encode(response, extraData)', () => {
    const lookup = decodeOffchainLookup(revertData);
    expect(encodeCcipCallback(lookup, RESPONSE)).toBe(
      concat([CALLBACK_FUNCTION, encodeAbiParameters(parseAbiParameters('bytes, bytes'), [RESPONSE, EXTRA_DATA])]),
    );
  });

  test('decodeOffchainLookup rejects a different error', () => {
    const other = encodeErrorResult({
      abi: [{ type: 'error', name: 'Other', inputs: [] }],
      errorName: 'Other',
      args: [],
    });
    expect(() => decodeOffchainLookup(other)).toThrow();
  });
});
