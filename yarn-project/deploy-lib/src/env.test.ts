import { describe, expect, it } from '@jest/globals';

import { type Env, hydrateProcessEnvForResolver, parseEnvFlag, requireEnv } from './env.js';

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

describe('hydrateProcessEnvForResolver', () => {
  it('reads the namespaced resolver manifest id and never falls back when KMS is present', async () => {
    const names = [
      'L1_PRIVATE_KEY',
      'OXIDE_L1_KMS_KEY_ID',
      'OXIDE_L1_KMS_ADDRESS',
      'ETHEREUM_HOST',
      'AZTEC_NODE_URL',
      'L1_CHAIN_ID',
    ] as const;
    const previous = new Map(names.map(name => [name, process.env[name]]));
    for (const name of names) {
      delete process.env[name];
    }

    const keyIds: string[] = [];
    let fallbackReads = 0;
    try {
      await hydrateProcessEnvForResolver({
        chainId: () => Promise.resolve('11155111'),
        l1RpcUrl: () => Promise.resolve('https://l1.example'),
        aztecNodeUrl: () => Promise.resolve('https://aztec.example'),
        deployerKey: () => {
          fallbackReads++;
          return Promise.reject(new Error('raw fallback must not be read'));
        },
        signingKeyArn: id => {
          keyIds.push(id);
          return Promise.resolve('arn:aws:kms:us-east-1:469938015483:key/resolver');
        },
        signingKeyAddress: id => {
          keyIds.push(id);
          return Promise.resolve('0x1111111111111111111111111111111111111111');
        },
      });

      expect(keyIds).toEqual(['deployer', 'deployer']);
      expect(fallbackReads).toBe(0);
      expect(process.env.OXIDE_L1_KMS_KEY_ID).toBe('arn:aws:kms:us-east-1:469938015483:key/resolver');
      expect(process.env.OXIDE_L1_KMS_ADDRESS).toBe('0x1111111111111111111111111111111111111111');
      expect(process.env.L1_PRIVATE_KEY).toBeUndefined();
    } finally {
      for (const name of names) {
        const value = previous.get(name);
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  });
});
