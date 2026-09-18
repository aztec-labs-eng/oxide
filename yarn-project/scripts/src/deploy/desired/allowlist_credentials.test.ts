import { afterEach, expect, jest, test } from '@jest/globals';
import * as childProcess from 'node:child_process';
import { readFileSync } from 'node:fs';

import type { DesiredContext } from './context.js';
import type { ResolvedLabel } from './resolve.js';
import { Resources } from './resources.js';

const calls: { operation: string; env: NodeJS.ProcessEnv }[] = [];
const provider = jest.fn(() =>
  Promise.resolve({
    accessKeyId: `fresh-${calls.length}`,
    secretAccessKey: 'fresh-secret',
    sessionToken: 'fresh-token',
  }),
);
const credentials = jest.fn((_profile?: string) => provider);
jest.unstable_mockModule('@oxide/deploy-lib/credentials.js', () => ({ cliCredentialProvider: credentials }));
jest.unstable_mockModule('./frontend.js', () => ({
  assertFrontendCheckout: () => Promise.resolve('reviewed-revision'),
}));
jest.unstable_mockModule('node:child_process', () => ({
  ...childProcess,
  execFile: (
    _command: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv },
    callback: (error: null, result: unknown) => void,
  ) => {
    calls.push({ operation: JSON.parse(readFileSync(args.at(-1)!, 'utf8')).operation, env: options.env });
    callback(null, { stdout: '' });
  },
}));
const { addFunderBinding } = await import('./allowlist.js');
afterEach(() => {
  jest.restoreAllMocks();
  calls.length = 0;
  provider.mockClear();
  credentials.mockClear();
});

test('KMS inspection and apply use fresh CLI credentials for the wallet account', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    AWS_PROFILE: 'wrong-account',
    AWS_ACCESS_KEY_ID: 'expired-id',
    AWS_SECRET_ACCESS_KEY: 'expired-secret',
    AWS_SESSION_TOKEN: 'expired-token',
    AWS_SECURITY_TOKEN: 'expired-legacy-token',
  });
  const context = {
    spec: {
      registrationOwner: { kind: 'kms', address: 'owner', keyArn: 'key', region: 'eu-west-2' },
      contracts: {},
      l1: { chainId: '11155111' },
    },
    contracts: { registrationController: { address: 'controller' } },
    rpc: { value: () => 'private-rpc' },
  } as unknown as DesiredContext;
  const label = {
    version: 'v10',
    inputs: { nameRegistry: 'registry' },
    predicted: { addresses: { fpcFunder: 'funder' } },
  } as unknown as ResolvedLabel;
  const resources = new Resources();
  const id = await addFunderBinding(resources, context, label, 'funder', [], {
    checkout: '/reviewed-wallet',
    profile: 'zkmoney-staging',
  });
  await resources.byId.get(id)!.apply!();
  expect(calls.map(call => call.operation)).toEqual(['inspect', 'apply']);
  expect(credentials.mock.calls).toEqual([['zkmoney-staging'], ['zkmoney-staging']]);
  for (const [index, { env }] of calls.entries()) {
    expect(env.AWS_ACCESS_KEY_ID).toBe(`fresh-${index}`);
    expect(env.AWS_SECRET_ACCESS_KEY).toBe('fresh-secret');
    expect(env.AWS_SESSION_TOKEN).toBe('fresh-token');
    expect(env.AWS_PROFILE).toBeUndefined();
    expect(env.AWS_SECURITY_TOKEN).toBeUndefined();
    expect(env.DESIRED_L1_RPC_URL).toBe('private-rpc');
  }
  expect(process.env.AWS_ACCESS_KEY_ID).toBe('expired-id');
});
