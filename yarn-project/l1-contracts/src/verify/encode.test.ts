import { type Abi, type AbiParameter, encodeAbiParameters } from 'viem';

import { encodeConstructorArgs } from './encode.js';

describe('encodeConstructorArgs', () => {
  test('returns 0x when the ABI has no constructor', () => {
    const abi = [{ type: 'function', name: 'foo', inputs: [], outputs: [], stateMutability: 'view' }] as const;
    expect(encodeConstructorArgs(abi as unknown as Abi, [])).toBe('0x');
  });

  test('returns 0x for an argless constructor (e.g. CertManager)', () => {
    const abi = [{ type: 'constructor', inputs: [], stateMutability: 'nonpayable' }] as const;
    expect(encodeConstructorArgs(abi as unknown as Abi)).toBe('0x');
  });

  test('encodes a single bool (e.g. MockPredicate(succeeds))', () => {
    const abi = [
      { type: 'constructor', inputs: [{ name: 'succeeds', type: 'bool' }], stateMutability: 'nonpayable' },
    ] as const;
    // bool true → a single 32-byte word with the low bit set.
    expect(encodeConstructorArgs(abi as unknown as Abi, [true])).toBe(
      '0x0000000000000000000000000000000000000000000000000000000000000001',
    );
  });

  test('encodes a single address (e.g. NitroValidator(certManager))', () => {
    const abi = [
      { type: 'constructor', inputs: [{ name: 'certManager', type: 'address' }], stateMutability: 'nonpayable' },
    ] as const;
    const addr = '0x00000000000000000000000000000000000000Ad';
    expect(encodeConstructorArgs(abi as unknown as Abi, [addr])).toBe(
      '0x00000000000000000000000000000000000000000000000000000000000000ad',
    );
  });

  test('matches viem encodeAbiParameters for a mixed-type constructor (e.g. OxideTestERC20)', () => {
    const inputs = [
      { name: 'name', type: 'string' },
      { name: 'symbol', type: 'string' },
      { name: 'owner', type: 'address' },
    ] as const;
    const abi = [{ type: 'constructor', inputs, stateMutability: 'nonpayable' }] as const;
    const args = ['Test', 'TST', '0x0000000000000000000000000000000000000001'];
    expect(encodeConstructorArgs(abi as unknown as Abi, args)).toBe(
      encodeAbiParameters(inputs as readonly AbiParameter[], args),
    );
  });

  test('encodes a struct/tuple argument (e.g. TestCertManager root args)', () => {
    const inputs = [
      {
        name: 'root',
        type: 'tuple',
        components: [
          { name: 'certHash', type: 'bytes32' },
          { name: 'notAfter', type: 'uint256' },
          { name: 'maxPathLen', type: 'uint256' },
        ],
      },
    ] as const;
    const abi = [{ type: 'constructor', inputs, stateMutability: 'nonpayable' }] as const;
    const root = {
      certHash: `0x${'11'.repeat(32)}`,
      notAfter: 1893456000n,
      maxPathLen: 3n,
    };
    expect(encodeConstructorArgs(abi as unknown as Abi, [root])).toBe(
      encodeAbiParameters(inputs as readonly AbiParameter[], [root]),
    );
  });
});
