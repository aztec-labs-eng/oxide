import { describe, expect, it } from '@jest/globals';
import { getAddress } from 'viem';

import { computeSIPAAddress } from './sipa_factory.js';

describe('computeSIPAAddress', () => {
  // The expected addresses are what a factory's predictSIPA returned on anvil, for a factory deployed at the address.
  const factory = '0xe7f1725e7734ce288f8367e1bb143e90bb3f0512';

  it.each([
    {
      args: {
        implementation: '0xCafac3dD18aC6c6e92c921884f9E4176737C052c',
        intentHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
        recoveryCommitment: '0x0033333333333333333333333333333333333333333333333333333333333333',
        resweepable: true,
      },
      expected: '0xAFA6aD7563a21702F6D5924871Ee1474FB3a8F33',
    },
    {
      args: {
        implementation: '0xCafac3dD18aC6c6e92c921884f9E4176737C052c',
        intentHash: '0x0000000000000000000000000000000000000000000000000000000000000001',
        recoveryCommitment: '0x0000000000000000000000000000000000000000000000000000000000000002',
        resweepable: false,
      },
      expected: '0xC16dFD972fa79618Bfd7048d71A7C16f06675113',
    },
  ] as const)('returns the address that the factory predicts', ({ args, expected }) => {
    expect(computeSIPAAddress(factory, args)).toBe(getAddress(expected));
  });
});
