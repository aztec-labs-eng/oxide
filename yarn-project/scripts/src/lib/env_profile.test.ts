import { describe, expect, it } from '@jest/globals';

import { profileFor } from './env_profile.js';
import type { DeployEnv } from './state.js';

const ALL_ENVS: DeployEnv[] = ['local', 'dev', 'staging', 'prod'];
const TEST_ENVS: DeployEnv[] = ['local', 'dev', 'staging'];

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
        feePayment: 'sponsored',
        selfDrivesL2Blocks: true,
        deploysAccountAbstraction: true,
        stagesServices: true,
        doesEns: true,
        requiresRelayer: true,
      });
    }
  });

  it('prod binds to a seeded token, pays with fee juice, and runs the resolver but no relayer or ERC-4337 stack', () => {
    expect(profileFor('prod')).toEqual({
      env: 'prod',
      l1Token: 'seeded',
      feePayment: 'fee-juice',
      selfDrivesL2Blocks: false,
      deploysAccountAbstraction: false,
      stagesServices: true,
      doesEns: false,
      requiresRelayer: false,
    });
  });

  // Cross-field invariants that would indicate a mis-edited table rather than a new intended env.
  it('never self-drives on an env without a sponsored payer', () => {
    for (const env of ALL_ENVS) {
      const p = profileFor(env);
      if (p.feePayment === 'fee-juice') {
        expect(p.selfDrivesL2Blocks).toBe(false);
      }
    }
  });

  it('stages services everywhere — the resolver record every env signs up needs a live gateway', () => {
    for (const env of ALL_ENVS) {
      expect(profileFor(env).stagesServices).toBe(true);
    }
  });

  it('only deploys a test token where account abstraction is provisioned', () => {
    for (const env of ALL_ENVS) {
      const p = profileFor(env);
      expect(p.l1Token === 'deploy-test').toBe(p.deploysAccountAbstraction);
    }
  });
});
