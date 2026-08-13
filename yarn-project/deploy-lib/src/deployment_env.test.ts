import { describe, expect, it } from '@jest/globals';

import { type DeploymentEnv, parseDeploymentEnvFlag, requireDeploymentEnv } from './deployment_env.js';

describe('requireDeploymentEnv', () => {
  it('accepts every supported deployment env, including prod and sandbox', () => {
    for (const deploymentEnv of ['dev', 'staging', 'prod', 'sandbox'] as DeploymentEnv[]) {
      expect(requireDeploymentEnv(deploymentEnv)).toBe(deploymentEnv);
    }
  });
  it('rejects unknown values', () => {
    expect(() => requireDeploymentEnv('bogus')).toThrow(/not supported/);
    expect(() => requireDeploymentEnv('production')).toThrow(/not supported/);
  });
});

describe('parseDeploymentEnvFlag', () => {
  it('throws when --deployment-env is absent — a deployment env is never inferred', () => {
    expect(() => parseDeploymentEnvFlag([])).toThrow(/--deployment-env is required/);
  });
  it('parses staging — the import target the gates must accept', () => {
    expect(parseDeploymentEnvFlag(['--deployment-env', 'staging'])).toBe('staging');
  });
});
