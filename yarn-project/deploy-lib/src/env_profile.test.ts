import { describe, expect, it } from '@jest/globals';

import { profileFor } from './env_profile.js';
import type { Env } from './state.js';

const ALL_ENVS: Env[] = ['dev', 'staging', 'prod'];
const TEST_ENVS: Env[] = ['dev', 'staging'];

describe('profileFor', () => {
  it('returns a profile naming its own env, for every env', () => {
    for (const env of ALL_ENVS) {
      expect(profileFor(env).env).toBe(env);
    }
  });

  it('keeps every test env on the pre-prod behavior', () => {
    for (const env of TEST_ENVS) {
      expect(profileFor(env)).toEqual({
        env,
        l1Token: 'deploy-test',
        domainOwner: env === 'dev' ? 'generated' : 'supplied',
        deploysAccountAbstraction: true,
        doesEns: true,
        requiresRelayer: true,
        fpcFundingCut: '250000000000000000',
        teeFleet: {
          instanceType: 'c5.xlarge',
          minCapacity: 1,
          maxSize: expect.any(Number),
          routerCount: 1,
          drainGraceSeconds: 30,
          deregisterSettleSeconds: 0,
          feeJuiceLowThreshold: 10,
        },
      });
    }
  });

  it('prod takes its domain owner as an input and runs no relayer or ERC-4337 stack', () => {
    expect(profileFor('prod')).toEqual({
      env: 'prod',
      l1Token: 'seeded',
      domainOwner: 'supplied',
      deploysAccountAbstraction: false,
      doesEns: false,
      requiresRelayer: false,
      fpcFundingCut: '250000000000000000',
      teeFleet: {
        instanceType: 'c5.4xlarge',
        minCapacity: 2,
        maxSize: expect.any(Number),
        routerCount: 2,
        drainGraceSeconds: 240,
        deregisterSettleSeconds: 30,
        feeJuiceLowThreshold: 10,
      },
    });
  });

  it('keeps the fleet floor inside the ceiling, with a single-host death never a full prod outage', () => {
    for (const env of ALL_ENVS) {
      const { teeFleet } = profileFor(env);
      expect(teeFleet.minCapacity).toBeLessThanOrEqual(teeFleet.maxSize);
      expect(teeFleet.minCapacity).toBeGreaterThanOrEqual(1);
    }
    expect(profileFor('prod').teeFleet.minCapacity).toBeGreaterThanOrEqual(2);
  });

  it('gives prod a drain grace that covers the longest legal request', () => {
    expect(profileFor('prod').teeFleet.drainGraceSeconds).toBeGreaterThanOrEqual(180);
    for (const env of TEST_ENVS) {
      expect(profileFor(env).teeFleet.drainGraceSeconds).toBeLessThan(180);
    }
  });

  it('only generates its own domain owner where the token is a throwaway too', () => {
    for (const env of ALL_ENVS) {
      const p = profileFor(env);
      if (p.domainOwner === 'generated') {
        expect(p.l1Token).toBe('deploy-test');
      }
    }
    expect(profileFor('prod').domainOwner).toBe('supplied');
    expect(profileFor('staging').domainOwner).toBe('supplied');
  });

  it('keeps exactly one env able to sign its own name claims', () => {
    expect(ALL_ENVS.filter(env => profileFor(env).domainOwner === 'generated')).toEqual(['dev']);
  });

  it('configures ENS outside production', () => {
    expect(ALL_ENVS.filter(env => profileFor(env).doesEns)).toEqual(['dev', 'staging']);
  });
});
