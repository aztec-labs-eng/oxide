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
        selfDrivesL2Blocks: env === 'local',
        deploysAccountAbstraction: true,
        stagesServices: true,
        doesEns: true,
        requiresRelayer: true,
        teeFleet: {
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
      teeFleet: {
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

  // A terminating host stops being advertised but stays resolvable for this long, so on prod it must
  // outlast the longest legal sealed call or in-flight work gets cut off. Test envs trade that for
  // fast redeploys: a cut-off client just re-fetches and re-seals.
  it('gives prod a drain grace that covers the longest legal request', () => {
    expect(profileFor('prod').teeFleet.drainGraceSeconds).toBeGreaterThanOrEqual(180);
    for (const env of TEST_ENVS) {
      expect(profileFor(env).teeFleet.drainGraceSeconds).toBeLessThan(180);
    }
  });

  // Only a local sequencer needs help: it builds one block per tx, so a bridged L1->L2 message never
  // becomes consumable while no L2 txs flow. Every networked env gets block production for free, where
  // filler txs would be pure cost and junk state.
  it('self-drives filler blocks only on local', () => {
    for (const env of ALL_ENVS) {
      expect(profileFor(env).selfDrivesL2Blocks).toBe(env === 'local');
    }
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
