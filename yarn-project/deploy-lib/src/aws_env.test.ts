import { describe, expect, it } from '@jest/globals';

import { type DeployEnv, parseEnvFlag, requireDeployEnv } from './aws_env.js';

describe('requireDeployEnv', () => {
  it('accepts every supported env, including prod', () => {
    for (const env of ['dev', 'staging', 'prod'] as DeployEnv[]) {
      expect(requireDeployEnv(env)).toBe(env);
    }
  });
  it('rejects unknown values', () => {
    expect(() => requireDeployEnv('bogus')).toThrow(/not supported/);
    expect(() => requireDeployEnv('production')).toThrow(/not supported/);
  });
});

describe('parseEnvFlag', () => {
  it('throws when --env is absent — an env is never inferred', () => {
    expect(() => parseEnvFlag([])).toThrow(/--env is required/);
  });
  it('parses staging — the import target the gates must accept', () => {
    expect(parseEnvFlag(['--env', 'staging'])).toBe('staging');
  });
});
