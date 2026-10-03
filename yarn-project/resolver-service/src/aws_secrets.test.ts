import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { afterEach, expect, jest, test } from '@jest/globals';

import { loadAwsSecrets } from './aws_secrets.js';

const originalEnv = { ...process.env };
afterEach(() => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
});

test('the gateway resolves the reviewed L1 RPC JSON field at its exact secret version', async () => {
  process.env.OXIDE_RESOLVER_L1_RPC_URL_SECRET_ID = 'staging-rpc';
  process.env.OXIDE_RESOLVER_L1_RPC_URL_SECRET_VERSION_ID = 'reviewed';
  process.env.OXIDE_RESOLVER_L1_RPC_URL_SECRET_JSON_FIELD = 'url';
  const send = jest
    .spyOn(SecretsManagerClient.prototype, 'send')
    .mockResolvedValue({ SecretString: '{"url":"https://rpc.invalid/private"}', VersionId: 'reviewed' } as never);
  const destroy = jest.spyOn(SecretsManagerClient.prototype, 'destroy');
  await loadAwsSecrets();
  expect((send.mock.calls[0][0] as { input: unknown }).input).toEqual({
    SecretId: 'staging-rpc',
    VersionId: 'reviewed',
  });
  expect(process.env.OXIDE_RESOLVER_L1_RPC_URL).toBe('https://rpc.invalid/private');
  expect(destroy).toHaveBeenCalledTimes(1);
});

test('a mismatched version cannot replace the gateway RPC and closes the client', async () => {
  process.env.OXIDE_RESOLVER_L1_RPC_URL_SECRET_ID = 'staging-rpc';
  process.env.OXIDE_RESOLVER_L1_RPC_URL_SECRET_VERSION_ID = 'reviewed';
  delete process.env.OXIDE_RESOLVER_L1_RPC_URL;
  jest
    .spyOn(SecretsManagerClient.prototype, 'send')
    .mockResolvedValue({ SecretString: 'https://private.invalid', VersionId: 'other' } as never);
  const destroy = jest.spyOn(SecretsManagerClient.prototype, 'destroy');
  await expect(loadAwsSecrets()).rejects.toThrow('different version');
  expect(process.env.OXIDE_RESOLVER_L1_RPC_URL).toBeUndefined();
  expect(destroy).toHaveBeenCalledTimes(1);
});

test('the watcher loads public node and SDN URLs from SSM Strings at startup', async () => {
  process.env.OXIDE_RESOLVER_AZTEC_NODE_URL_SSM_PARAMETER = '/oxide/dev/deploy/AZTEC_NODE_URL';
  process.env.OXIDE_RESOLVER_SDN_URL_SSM_PARAMETER = '/oxide/dev/deploy/RESOLVER_SDN_URL';
  const send = jest
    .spyOn(SSMClient.prototype, 'send')
    .mockResolvedValueOnce({ Parameter: { Type: 'String', Value: 'https://node.invalid' } } as never)
    .mockResolvedValueOnce({ Parameter: { Type: 'String', Value: 'https://sdn.invalid' } } as never);
  await loadAwsSecrets();
  expect((send.mock.calls[0][0] as { input: unknown }).input).toEqual({
    Name: '/oxide/dev/deploy/AZTEC_NODE_URL',
  });
  expect(process.env.OXIDE_RESOLVER_AZTEC_NODE_URL).toBe('https://node.invalid');
  expect(process.env.OXIDE_RESOLVER_SDN_URL).toBe('https://sdn.invalid');
});

test('the watcher rejects a SecureString in the public variable path', async () => {
  process.env.OXIDE_RESOLVER_AZTEC_NODE_URL_SSM_PARAMETER = '/oxide/dev/deploy/AZTEC_NODE_URL';
  jest
    .spyOn(SSMClient.prototype, 'send')
    .mockResolvedValue({ Parameter: { Type: 'SecureString', Value: 'private' } } as never);
  await expect(loadAwsSecrets()).rejects.toThrow('not a nonempty SSM String');
});
