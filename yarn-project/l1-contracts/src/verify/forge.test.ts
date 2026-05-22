import { buildVerifyArgs, explorerAddressUrl, isAlreadyVerified } from './forge.js';
import type { ContractDeployment } from './types.js';

function deployment(overrides: Partial<ContractDeployment> = {}): ContractDeployment {
  return {
    name: 'TEEPortal',
    fqn: 'src/oxide/TEEPortal.sol:TEEPortal',
    address: '0x000000000000000000000000000000000000dEaD',
    constructorArgs: '0x',
    sourceKind: 'foundry',
    ...overrides,
  };
}

describe('buildVerifyArgs', () => {
  test('builds the core forge verify-contract invocation', () => {
    const args = buildVerifyArgs(deployment(), { chain: 'sepolia' });
    expect(args).toEqual([
      'verify-contract',
      '0x000000000000000000000000000000000000dEaD',
      'src/oxide/TEEPortal.sol:TEEPortal',
      '--chain',
      'sepolia',
      '--watch',
    ]);
  });

  test('omits --constructor-args when the constructor takes none', () => {
    const args = buildVerifyArgs(deployment({ constructorArgs: '0x' }), { chain: 'sepolia' });
    expect(args).not.toContain('--constructor-args');
  });

  test('appends --constructor-args when present', () => {
    const ctor = `0x${'00'.repeat(31)}01` as const;
    const args = buildVerifyArgs(deployment({ constructorArgs: ctor }), { chain: 'sepolia' });
    const i = args.indexOf('--constructor-args');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe(ctor);
  });

  test('never places the api key on the command line', () => {
    const args = buildVerifyArgs(deployment(), { chain: 'sepolia' });
    expect(args).not.toContain('--etherscan-api-key');
  });
});

describe('isAlreadyVerified', () => {
  test.each([
    'Contract source code already verified',
    'Smart-contract already verified.',
    'This contract has already been verified',
    'ALREADY VERIFIED',
  ])('treats %j as already-verified', output => {
    expect(isAlreadyVerified(output)).toBe(true);
  });

  test('does not match a fresh successful verification', () => {
    expect(isAlreadyVerified('Contract successfully verified')).toBe(false);
  });
});

describe('explorerAddressUrl', () => {
  test('maps sepolia to the etherscan source tab', () => {
    expect(explorerAddressUrl('sepolia', '0xabc')).toBe('https://sepolia.etherscan.io/address/0xabc#code');
  });

  test('is case-insensitive on the chain name', () => {
    expect(explorerAddressUrl('Sepolia', '0xabc')).toBe('https://sepolia.etherscan.io/address/0xabc#code');
  });

  test('returns null for an unmapped chain', () => {
    expect(explorerAddressUrl('optimism', '0xabc')).toBeNull();
  });
});
