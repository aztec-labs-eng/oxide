import { describe, expect, it } from '@jest/globals';

import { type DeployEnv, isAwsEnv, parseEnvFlag, requireDeployEnv } from './aws_env.js';

describe('requireDeployEnv', () => {
  it('accepts every supported env, including prod', () => {
    for (const env of ['local', 'dev', 'staging', 'prod'] as DeployEnv[]) {
      expect(requireDeployEnv(env)).toBe(env);
    }
  });
  it('rejects unknown values', () => {
    expect(() => requireDeployEnv('bogus')).toThrow(/not supported/);
    expect(() => requireDeployEnv('production')).toThrow(/not supported/);
  });
});

describe('parseEnvFlag', () => {
  it('defaults to local when --env is absent', () => {
    expect(parseEnvFlag([])).toBe('local');
  });
  it('parses staging — the import target the gates must accept', () => {
    expect(parseEnvFlag(['--env', 'staging'])).toBe('staging');
  });
});

describe('isAwsEnv', () => {
  it('is true for every AWS-backed env', () => {
    expect(isAwsEnv('dev')).toBe(true);
    expect(isAwsEnv('staging')).toBe(true);
    expect(isAwsEnv('prod')).toBe(true);
  });
  it('is false only for local', () => {
    expect(isAwsEnv('local')).toBe(false);
  });
});
