import { describe, expect, it } from '@jest/globals';

import { type Env, parseEnvFlag, requireEnv } from './env.js';

describe('requireEnv', () => {
  it('accepts every supported env, including prod', () => {
    for (const env of ['dev', 'staging', 'prod'] as Env[]) {
      expect(requireEnv(env)).toBe(env);
    }
  });
  it('rejects unknown values', () => {
    expect(() => requireEnv('bogus')).toThrow(/not supported/);
    expect(() => requireEnv('production')).toThrow(/not supported/);
  });
});

describe('parseEnvFlag', () => {
  it('throws when the flag is absent — an env is never inferred', () => {
    expect(() => parseEnvFlag([])).toThrow(/--env is required/);
  });
  it('parses staging — the import target the gates must accept', () => {
    expect(parseEnvFlag(['--env', 'staging'])).toBe('staging');
  });
  it('rejects a valueless or unknown flag', () => {
    expect(() => parseEnvFlag(['--env'])).toThrow(/--env requires a value/);
    expect(() => parseEnvFlag(['--env', 'bogus'])).toThrow(/not supported/);
  });
});
