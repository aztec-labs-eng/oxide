import { VersionState } from '@oxide/deploy-lib/state.js';

import type { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, PutParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const values = new Map<string, string>();
const writes: string[] = [];
const ssm = {
  send(cmd: unknown) {
    if (cmd instanceof GetParameterCommand) {
      const value = values.get(cmd.input.Name!);
      if (value === undefined) {
        throw Object.assign(new Error('Missing parameter'), { name: 'ParameterNotFound' });
      }
      return Promise.resolve({ Parameter: { Value: value } });
    }
    if (cmd instanceof PutParameterCommand) {
      writes.push(cmd.input.Name!);
      values.set(cmd.input.Name!, cmd.input.Value!);
      return Promise.resolve({});
    }
    throw new Error('Unexpected SSM command');
  },
};
const state = new VersionState('v2', ssm as unknown as SSMClient, {} as SecretsManagerClient, 'prod');
jest.unstable_mockModule('./guards.js', () => ({ withVersionState: () => Promise.resolve(state) }));
const { seed } = await import('./seed.js');
const oldFactory = `0x${'11'.repeat(20)}`;
const newFactory = `0x${'22'.repeat(20)}`;
const factoryKey = state.versionParam('swap-escrow-factory');
const base = new Map([
  [state.versionParam('aztec-node-url'), 'https://node.example/'],
  [state.versionParam('rollup-version'), '4248422647'],
  [state.versionParam('fee-juice-bridge-amount'), '123'],
]);

beforeEach(() => {
  values.clear();
  for (const [key, value] of base) {
    values.set(key, value);
  }
  values.set(factoryKey, oldFactory);
  writes.length = 0;
});

describe('seed --force with only --swap-escrow-factory', () => {
  it('replaces the factory without requiring or rewriting the base inputs', async () => {
    await seed(['--version', 'v2', '--swap-escrow-factory', newFactory, '--force']);
    expect(writes).toEqual([factoryKey]);
    expect(values).toEqual(new Map([...base, [factoryKey, newFactory]]));
  });
});
