import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import { expect, jest, test } from '@jest/globals';

import { canonicalJson } from './plan.js';
import { readSecret } from './secrets.js';

const fixture = (result: unknown) => {
  const send = jest.fn<(command: unknown) => Promise<unknown>>().mockResolvedValue(result);
  return {
    send,
    clients: { secrets: { send } as unknown as SecretsManagerClient, ssm: { send } as unknown as SSMClient },
  };
};

test('secret values stay out of JSON while the exact AWS version is available for the plan', async () => {
  const f = fixture({ SecretString: 'private-value', VersionId: 'version-1' });
  const secret = await readSecret({ service: 'secrets-manager', name: 'oxide/staging/signer' }, f.clients);
  expect(secret.value()).toBe('private-value');
  expect(secret.identity).toEqual({ service: 'secrets-manager', name: 'oxide/staging/signer', version: 'version-1' });
  expect(f.send.mock.calls[0][0]).toBeInstanceOf(GetSecretValueCommand);
  expect(() => JSON.stringify({ accidental: secret })).toThrow('cannot be serialized');
  expect(() => canonicalJson({ accidental: secret })).toThrow('finite JSON');
  expect(JSON.stringify(secret.identity)).not.toContain('private-value');
});

test('an existing SSM account record can supply its private key without serializing its JSON payload', async () => {
  const f = fixture({ Parameter: { Value: '{"secret":"private-value","salt":"public-salt"}', Version: 4 } });
  const secret = await readSecret(
    {
      service: 'ssm',
      name: '/oxide/staging/versions/v9/l2-operator-account-secret',
      version: '4',
      jsonField: 'secret',
    },
    f.clients,
  );
  expect(secret.value()).toBe('private-value');
  expect(secret.identity.version).toBe('4');
  const command = f.send.mock.calls[0][0] as GetParameterCommand;
  expect(command).toBeInstanceOf(GetParameterCommand);
  expect(command.input).toEqual({
    Name: '/oxide/staging/versions/v9/l2-operator-account-secret:4',
    WithDecryption: true,
  });
});

test('a missing version or a different pinned version fails before returning a secret', async () => {
  const missing = fixture({ SecretString: 'private-value' });
  await expect(readSecret({ service: 'secrets-manager', name: 'key' }, missing.clients)).rejects.toThrow(
    'no value or version',
  );
  const changed = fixture({ SecretString: 'private-value', VersionId: 'new' });
  await expect(
    readSecret({ service: 'secrets-manager', name: 'key', version: 'old' }, changed.clients),
  ).rejects.toThrow('different version');
});

test('malformed secret JSON does not include the secret payload in the error', async () => {
  const f = fixture({ Parameter: { Value: 'private-value', Version: 1 } });
  await expect(readSecret({ service: 'ssm', name: 'key', jsonField: 'secret' }, f.clients)).rejects.toThrow(
    'Secret reference key is not a JSON document.',
  );
});

test('secret parsing and reported errors contain neither the secret nor a retained transport cause', async () => {
  const { ResolvedSecret, publicError, secretField } = await import('./secrets.js');
  const value = `0x${'ff'.repeat(32)}`;
  const secret = new ResolvedSecret({ service: 'ssm', name: 'operator', version: '1' }, value);
  expect(() => secretField(secret)).toThrow('operator is not a valid field');
  try {
    secretField(secret);
  } catch (error) {
    expect(String(error)).not.toContain(value);
  }
  const nested = new Error(`request to ${value} failed`, { cause: new Error(value) });
  const safe = publicError(nested, [secret]);
  expect(safe.message).toBe('request to [redacted] failed');
  expect(safe.cause).toBeUndefined();
});
