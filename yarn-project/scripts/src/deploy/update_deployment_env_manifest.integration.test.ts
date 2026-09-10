import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { deployment, shared } from '../lib/deployment_env_manifest.fixtures.js';
import * as manifest from '../lib/deployment_env_manifest.js';

const publish = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
const check = jest
  .fn<typeof import('./swap_factory_check.js').assertSwapFactoryCompatible>()
  .mockResolvedValue(undefined);
const guard = jest.fn<() => Promise<string>>().mockResolvedValue('11155111');
jest.unstable_mockModule('../lib/deployment_env_manifest.js', () => ({
  ...manifest,
  publishDeploymentEnvManifest: publish,
  readSharedConfig: () => Promise.resolve(shared()),
}));
jest.unstable_mockModule('./swap_factory_check.js', () => ({ assertSwapFactoryCompatible: check }));
jest.unstable_mockModule('./guards.js', () => ({ chainGuard: guard }));
const { run } = await import('./update_deployment_env_manifest.js');
const argv = process.argv;

beforeEach(() => {
  publish.mockClear();
  check.mockReset().mockResolvedValue(undefined);
  guard.mockReset().mockResolvedValue('11155111');
  process.argv = [
    'node',
    'manifest',
    '--git-sha',
    'a'.repeat(40),
    '--frozen-notes-refund-vk-sha256',
    'b'.repeat(64),
    '--frozen-deposit-refund-vk-sha256',
    'c'.repeat(64),
    '--unprocessed-deposit-refund-vk-sha256',
    'd'.repeat(64),
  ];
  jest.spyOn(DeploymentEnvState, 'forDeploymentEnv').mockReturnValue({
    kmsKeyArn: () => Promise.resolve('kms-test'),
    getRegistrationController: () => Promise.resolve(undefined),
    deploymentEnvManifestUrl: () => Promise.resolve('https://manifest.example'),
  } as unknown as DeploymentEnvState);
});
afterEach(() => {
  process.argv = argv;
  jest.restoreAllMocks();
});

function state(factory?: string) {
  jest.spyOn(VersionState, 'forDeploymentEnv').mockReturnValue({
    deploymentEnvManifestBucket: () => Promise.resolve('bucket'),
    deploymentEnvManifestCloudfrontId: () => Promise.resolve('distribution'),
    readDeployment: () => Promise.resolve({ ...deployment('v2', 0x2000), swapEscrowFactory: factory }),
    l1RpcUrl: () => Promise.resolve('https://rpc.example'),
  } as unknown as VersionState);
}

describe('manifest swap factory publication gate', () => {
  it.each([true, false])('does not publish an incompatible factory (plan=%s)', async plan => {
    state('0x0000000000000000000000000000000000000011');
    check.mockRejectedValue(new Error('incompatible factory'));
    await expect(run({ deploymentEnv: 'staging', version: 'v2', plan })).rejects.toThrow('incompatible factory');
    expect(guard).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes a checked factory', async () => {
    state('0x0000000000000000000000000000000000000011');
    await run({ deploymentEnv: 'staging', version: 'v2', plan: true });
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'publicClient' }),
      '0x0000000000000000000000000000000000000011',
      expect.any(String),
    );
    expect(check.mock.calls[0]?.[2]).toBe(shared().token);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(check.mock.invocationCallOrder[0]).toBeLessThan(publish.mock.invocationCallOrder[0]);
  });

  it('stops before contract reads and publication on the wrong L1 chain', async () => {
    state('0x0000000000000000000000000000000000000011');
    guard.mockRejectedValue(new Error('Wrong RPC'));
    await expect(run({ deploymentEnv: 'staging', version: 'v2', plan: false })).rejects.toThrow('Wrong RPC');
    expect(check).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('still permits removal of an incompatible deployment', async () => {
    state('0x0000000000000000000000000000000000000011');
    process.argv.push('--remove', deployment('v2', 0x2000).portal);
    check.mockRejectedValue(new Error('incompatible factory'));
    await run({ deploymentEnv: 'staging', version: 'v2', plan: true });
    expect(check).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('does not require an RPC check for an entry with no swap factory', async () => {
    state();
    await run({ deploymentEnv: 'staging', version: 'v2', plan: true });
    expect(check).not.toHaveBeenCalled();
    expect(guard).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledTimes(1);
  });
});
