import { describe, expect, it } from '@jest/globals';
import { keccak256, toHex, zeroHash } from 'viem';

import { encodeUserRecordMetadata, userRecordStateHash } from './account_metadata_registry.js';

const RECORD = {
  l2Address: toHex(11n, { size: 32 }),
  rollupVersion: 7n,
  publicKey: { x: 1n, y: 2n },
  resolverOperator: '0x1111111111111111111111111111111111111111',
} as const;

describe('user record state hash', () => {
  it('hashes the abi-encoded record, and zero for an absent record', () => {
    expect(userRecordStateHash(RECORD)).toBe('0xd428e7e866b6c6cb6cbac2eb76f978e732d0fcfc83586e12f2d8c93ac2cb0b24');
    expect(userRecordStateHash(RECORD)).toBe(keccak256(encodeUserRecordMetadata(RECORD)));
    expect(userRecordStateHash()).toBe(zeroHash);
  });
});
