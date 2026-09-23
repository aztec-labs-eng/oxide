import { describe, expect, it, jest } from '@jest/globals';

import { parseRuntimeInputs, runtimeValue } from './runtime_inputs.js';

const key = '/oxide/staging/versions/v10/l2-operator-account-secret';
const ref = {
  service: 'ssm' as const,
  name: '/oxide/staging/keys/operator',
  version: '7',
  jsonField: 'secret',
  accountSalt: `0x${'01'.repeat(32)}`,
};
const document = { schema: 1 as const, environment: 'staging', version: 'v10', values: {}, secrets: { [key]: ref } };

describe('desired runtime inputs', () => {
  it.each([
    { ...document, values: [] },
    { ...document, secrets: [] },
    { ...document, values: { '/oxide/prod/l1/token-address': 'wrong' } },
    { ...document, values: { '/oxide/staging/versions/v9/portal': 'wrong' } },
    { ...document, values: { [key]: 'shadows secret' } },
    { ...document, secrets: { [key]: { ...ref, version: 'latest' } } },
  ])('rejects malformed and ambiguous runtime documents', candidate => {
    expect(() => parseRuntimeInputs(JSON.stringify(candidate), 'staging', 'v10')).toThrow();
  });

  it('resolves the pinned SSM version and combines a selected JSON key with its account salt', async () => {
    const send = jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue({ Parameter: { Value: JSON.stringify({ secret: 'private', salt: 'ignored' }), Version: 7 } });
    const inputs = parseRuntimeInputs(JSON.stringify(document), 'staging', 'v10');
    expect(await runtimeValue(inputs, key, { ssm: { send } as any, secrets: { send } as any })).toBe(
      JSON.stringify({ secret: 'private', salt: ref.accountSalt }),
    );
    expect(send.mock.calls[0][0].input).toEqual({ Name: `${ref.name}:7`, WithDecryption: true });
  });

  it('rejects a service response that returns another secret version', async () => {
    const send = jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue({ SecretString: 'private', VersionId: 'other' });
    const inputs = {
      ...document,
      secrets: { [key]: { service: 'secrets-manager' as const, name: 'key', version: 'pinned' } },
    };
    await expect(runtimeValue(inputs, key, { ssm: { send } as any, secrets: { send } as any })).rejects.toThrow(
      'different version',
    );
  });

  it('reports an invalid JSON field without exposing the secret', async () => {
    const send = jest
      .fn<(...args: any[]) => Promise<any>>()
      .mockResolvedValue({ Parameter: { Value: 'private-not-json', Version: 7 } });
    await expect(runtimeValue(document, key, { ssm: { send } as any, secrets: { send } as any })).rejects.toThrow(
      'not valid JSON',
    );
  });
});
