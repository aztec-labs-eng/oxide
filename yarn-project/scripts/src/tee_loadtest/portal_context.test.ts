import { VersionState } from '@oxide/deploy-lib/state.js';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { hydratePortalEnvFromAws } from './portal_context.js';

const PORTAL_ENV_KEYS = ['PORTAL_ADDRESS', 'L1_CHAIN_ID', 'L2_TOKEN_ADDRESS', 'ROLLUP_VERSION', 'TEE_ENCLAVE_HTTP_URL'];
const initialEnv = Object.fromEntries(PORTAL_ENV_KEYS.map(key => [key, process.env[key]]));

describe('hydratePortalEnvFromAws', () => {
  beforeEach(() => {
    for (const key of PORTAL_ENV_KEYS) {
      delete process.env[key];
    }
    jest.spyOn(VersionState.prototype, 'chainId').mockResolvedValue('11155111');
    jest.spyOn(VersionState.prototype, 'getAztecDeployment').mockResolvedValue({
      registry: '0x1111111111111111111111111111111111111111',
      rollupVersion: '1821665230',
    });
    jest.spyOn(VersionState.prototype, 'getPortal').mockResolvedValue('0x2222222222222222222222222222222222222222');
    jest.spyOn(VersionState.prototype, 'getL2Token').mockResolvedValue('0x1234');
    jest.spyOn(VersionState.prototype, 'getEnclaveUrl').mockResolvedValue('https://enclave.example/rpc');
    jest.spyOn(VersionState.prototype, 'rollupVersionPin').mockResolvedValue('');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const key of PORTAL_ENV_KEYS) {
      if (initialEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = initialEnv[key];
      }
    }
  });

  it('uses the deployed rollup version when the optional pin is absent', async () => {
    await hydratePortalEnvFromAws('dev', 'load');
    expect(process.env.ROLLUP_VERSION).toBe('1821665230');
    expect(process.env.PORTAL_ADDRESS).toBe('0x2222222222222222222222222222222222222222');
    expect(process.env.L1_CHAIN_ID).toBe('11155111');
    expect(process.env.L2_TOKEN_ADDRESS).toBe('0x1234');
    expect(process.env.TEE_ENCLAVE_HTTP_URL).toBe('https://enclave.example/rpc');
    expect(VersionState.prototype.rollupVersionPin).not.toHaveBeenCalled();
  });

  it('uses the deployed version even if the drift pin has changed', async () => {
    jest.mocked(VersionState.prototype.rollupVersionPin).mockResolvedValue('999');
    await hydratePortalEnvFromAws('dev', 'load');
    expect(process.env.ROLLUP_VERSION).toBe('1821665230');
  });

  it('rejects a missing resolved deployment instead of substituting the pin', async () => {
    jest.mocked(VersionState.prototype.getAztecDeployment).mockResolvedValue(undefined);
    jest.mocked(VersionState.prototype.rollupVersionPin).mockResolvedValue('1821665230');
    await expect(hydratePortalEnvFromAws('dev', 'load')).rejects.toThrow('aztec-deployment.rollupVersion');
  });

  it('preserves an explicit environment override', async () => {
    process.env.ROLLUP_VERSION = '123';
    await hydratePortalEnvFromAws('dev', 'load');
    expect(process.env.ROLLUP_VERSION).toBe('123');
  });
});
