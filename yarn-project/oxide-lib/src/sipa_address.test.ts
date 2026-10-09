import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { describe, expect, test } from '@jest/globals';

import { computeSIPAAddress } from './sipa_address.js';

const BASE = {
  sipaFactory: EthAddress.fromString('0x1111111111111111111111111111111111111111'),
  implementation: EthAddress.fromString('0x2222222222222222222222222222222222222222'),
  intentHash: Buffer.from('ab'.repeat(32), 'hex'),
  recoveryCommitment: Fr.fromBuffer(Buffer.from('00' + 'cd'.repeat(31), 'hex')),
  rollupVersion: 4n,
  resweepable: true,
};

const TABLE = EthAddress.fromString('0x3333333333333333333333333333333333333333');

describe('computeSIPAAddress', () => {
  test('an omitted table matches a zero table and uses the four-field args', () => {
    expect(computeSIPAAddress(BASE)).toEqual(computeSIPAAddress({ ...BASE, table: EthAddress.ZERO }));
  });

  test('a table changes the address', () => {
    expect(computeSIPAAddress({ ...BASE, table: TABLE })).not.toEqual(computeSIPAAddress(BASE));
  });

  test('a different table changes the address', () => {
    const other = EthAddress.fromString('0x4444444444444444444444444444444444444444');
    expect(computeSIPAAddress({ ...BASE, table: TABLE })).not.toEqual(computeSIPAAddress({ ...BASE, table: other }));
  });
});
