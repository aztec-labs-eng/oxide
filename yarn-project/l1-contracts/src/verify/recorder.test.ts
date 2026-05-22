import type { Abi } from 'viem';

import { createDeploymentRecorder, recordContract } from './recorder.js';

const BOOL_CTOR_ABI = [
  { type: 'constructor', inputs: [{ name: 'succeeds', type: 'bool' }], stateMutability: 'nonpayable' },
] as const;

describe('createDeploymentRecorder', () => {
  test('accumulates deployments in order', () => {
    const { recorder, deployments } = createDeploymentRecorder();
    recordContract(recorder, {
      name: 'A',
      fqn: 'src/A.sol:A',
      address: '0x00000000000000000000000000000000000000a1',
      abi: [{ type: 'constructor', inputs: [], stateMutability: 'nonpayable' }] as unknown as Abi,
    });
    recordContract(recorder, {
      name: 'B',
      fqn: 'src/B.sol:B',
      address: '0x00000000000000000000000000000000000000b2',
      abi: BOOL_CTOR_ABI as unknown as Abi,
      args: [true],
    });
    expect(deployments.map(d => d.name)).toEqual(['A', 'B']);
  });
});

describe('recordContract', () => {
  test('is a no-op when no recorder is supplied (helpers stay usable without verification wiring)', () => {
    expect(() =>
      recordContract(undefined, {
        name: 'A',
        fqn: 'src/A.sol:A',
        address: '0x00000000000000000000000000000000000000a1',
        abi: BOOL_CTOR_ABI as unknown as Abi,
        args: [true],
      }),
    ).not.toThrow();
  });

  test('encodes constructor args and defaults sourceKind to foundry', () => {
    const { recorder, deployments } = createDeploymentRecorder();
    recordContract(recorder, {
      name: 'MockPredicate',
      fqn: 'src/oxide/mocks/MockPredicate.sol:MockPredicate',
      address: '0x00000000000000000000000000000000000000a1',
      abi: BOOL_CTOR_ABI as unknown as Abi,
      args: [true],
    });
    expect(deployments[0]).toEqual({
      name: 'MockPredicate',
      fqn: 'src/oxide/mocks/MockPredicate.sol:MockPredicate',
      address: '0x00000000000000000000000000000000000000a1',
      constructorArgs: '0x0000000000000000000000000000000000000000000000000000000000000001',
      sourceKind: 'foundry',
    });
  });

  test('accepts an address object with toString()', () => {
    const { recorder, deployments } = createDeploymentRecorder();
    recordContract(recorder, {
      name: 'A',
      fqn: 'src/A.sol:A',
      address: { toString: () => '0x00000000000000000000000000000000000000a1' },
      abi: [{ type: 'constructor', inputs: [], stateMutability: 'nonpayable' }] as unknown as Abi,
    });
    expect(deployments[0].address).toBe('0x00000000000000000000000000000000000000a1');
    expect(deployments[0].constructorArgs).toBe('0x');
  });
});
