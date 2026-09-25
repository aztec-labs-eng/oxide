import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { describe, expect, it } from '@jest/globals';
import { privateKeyToAccount } from 'viem/accounts';

import { type SeedSsm, seedLabel } from './seed_label.js';

class FakeSsm {
  readonly store = new Map<string, { value: string; type: string; version: number }>();

  send(command: unknown): Promise<unknown> {
    if (command instanceof GetParameterCommand) {
      const stored = this.store.get(command.input.Name!);
      if (!stored) {
        return Promise.reject(Object.assign(new Error('not found'), { name: 'ParameterNotFound' }));
      }
      return Promise.resolve({ Parameter: { Value: stored.value, Version: stored.version } });
    }
    if (command instanceof PutParameterCommand) {
      const name = command.input.Name!;
      if (this.store.has(name) && !command.input.Overwrite) {
        return Promise.reject(Object.assign(new Error('exists'), { name: 'ParameterAlreadyExists' }));
      }
      this.store.set(name, { value: command.input.Value!, type: command.input.Type!, version: 1 });
      return Promise.resolve({ Version: 1 });
    }
    return Promise.reject(new Error('unexpected command'));
  }
}

const PREFIX = '/oxide/staging/versions/v12';

describe('seedLabel', () => {
  it('creates the relayer key and both L2 account secrets as SecureString parameters', async () => {
    const ssm = new FakeSsm();
    const seeded = await seedLabel(ssm as unknown as SeedSsm, 'staging', 'v12');

    const relayerKey = ssm.store.get(`${PREFIX}/relayer-key`)!;
    expect(relayerKey.type).toBe('SecureString');
    expect(seeded.relayer.address).toBe(privateKeyToAccount(relayerKey.value as `0x${string}`).address.toLowerCase());
    for (const role of ['operator', 'resolver'] as const) {
      const stored = ssm.store.get(`${PREFIX}/l2-${role}-account-secret`)!;
      expect(stored.type).toBe('SecureString');
      const parsed = JSON.parse(stored.value) as { secret: string; salt: string };
      expect(parsed.secret).toMatch(/^0x[0-9a-f]{64}$/);
      expect(seeded[role]).toMatchObject({ created: true, version: '1', salt: parsed.salt });
    }
  });

  it('keeps every parameter that exists and writes only the missing ones', async () => {
    const ssm = new FakeSsm();
    const key = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
    ssm.store.set(`${PREFIX}/relayer-key`, { value: key, type: 'SecureString', version: 3 });
    const seeded = await seedLabel(ssm as unknown as SeedSsm, 'staging', 'v12');
    expect(seeded.relayer).toMatchObject({ created: false, version: '3' });
    expect(ssm.store.get(`${PREFIX}/relayer-key`)!.value).toBe(key);
    expect(seeded.operator.created).toBe(true);

    const again = await seedLabel(ssm as unknown as SeedSsm, 'staging', 'v12');
    expect([again.relayer.created, again.operator.created, again.resolver.created]).toEqual([false, false, false]);
    expect(again.operator.salt).toBe(seeded.operator.salt);
  });

  it('refuses a label that a deployment spec cannot name, before it writes a parameter', async () => {
    const ssm = new FakeSsm();
    for (const label of ['V12', 'v12/relayer', '12']) {
      await expect(seedLabel(ssm as unknown as SeedSsm, 'staging', label)).rejects.toThrow(
        `${label} is not a label name`,
      );
    }
    expect(ssm.store.size).toBe(0);
  });
});
