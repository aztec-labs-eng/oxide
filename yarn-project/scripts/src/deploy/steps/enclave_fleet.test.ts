import { VersionState } from '@oxide/deploy-lib/state.js';

import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { run } from './enclave_fleet.js';

describe('enclave fleet step', () => {
  const saved = process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
  afterEach(() => {
    jest.restoreAllMocks();
    if (saved === undefined) {
      delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    } else {
      process.env.OXIDE_L1_PRIORITY_FEE_GWEI = saved;
    }
  });

  it('rejects a bad priority-fee override before it opens any state', async () => {
    const forDeploymentEnv = jest.spyOn(VersionState, 'forDeploymentEnv').mockImplementation(() => {
      throw new Error('state opened');
    });
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = 'fast';

    await expect(run({ deploymentEnv: 'dev', version: 'v9' })).rejects.toThrow(/decimal gwei/);
    expect(forDeploymentEnv).not.toHaveBeenCalled();
  });
});
