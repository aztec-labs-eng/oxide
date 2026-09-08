import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { profileFor } from './deployment_env_profile.js';
import type { DeploymentEnv } from './state.js';

const ALL_DEPLOYMENT_ENVS: DeploymentEnv[] = ['dev', 'staging', 'prod'];
const TEST_DEPLOYMENT_ENVS: DeploymentEnv[] = ['dev', 'staging'];
const TFVARS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../infra/bootstrap/deployment-envs',
);

function tfvarsAccountId(deploymentEnv: DeploymentEnv): string {
  const text = readFileSync(path.join(TFVARS_DIR, `${deploymentEnv}.tfvars`), 'utf8');
  const match = /^account_id\s*=\s*"(\d{12})"/m.exec(text);
  if (!match) {
    throw new Error(`no account_id in ${deploymentEnv}.tfvars`);
  }
  return match[1];
}

describe('profileFor', () => {
  it('returns a profile naming its own deployment env, for every deployment env', () => {
    for (const deploymentEnv of ALL_DEPLOYMENT_ENVS) {
      expect(profileFor(deploymentEnv).deploymentEnv).toBe(deploymentEnv);
    }
  });

  it('keeps every test deployment env on the pre-prod behavior', () => {
    for (const deploymentEnv of TEST_DEPLOYMENT_ENVS) {
      expect(profileFor(deploymentEnv)).toEqual({
        deploymentEnv,
        awsAccountId: deploymentEnv === 'staging' ? '469938015483' : '694559095512',
        l1Token: 'deploy-test',
        deploysAccountAbstraction: true,
        stagesServices: true,
        doesEns: true,
        requiresRelayer: true,
        fpcFundingCut: '250000000000000000',
        registrationSchedule: { min: '10000000000000000000', fee: '5000000000000000000' },
        requiresExplicitRegistrationSchedule: false,
        teeFleet: {
          httpsRequired: deploymentEnv === 'staging',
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

  it('prod binds to a seeded token and runs the resolver but no relayer or ERC-4337 stack', () => {
    expect(profileFor('prod')).toEqual({
      deploymentEnv: 'prod',
      awsAccountId: '432342420910',
      l1Token: 'seeded',
      deploysAccountAbstraction: false,
      stagesServices: true,
      doesEns: false,
      requiresRelayer: false,
      fpcFundingCut: '250000000000000000',
      registrationSchedule: { min: '10000000000000000000', fee: '5000000000000000000' },
      requiresExplicitRegistrationSchedule: true,
      teeFleet: {
        httpsRequired: true,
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

  it('pins awsAccountId to the bootstrap tfvars account_id of every deployment env', () => {
    for (const deploymentEnv of ALL_DEPLOYMENT_ENVS) {
      expect(profileFor(deploymentEnv).awsAccountId).toBe(tfvarsAccountId(deploymentEnv));
    }
  });

  it('keeps the fleet floor inside the ceiling, with a single-host death never a full prod outage', () => {
    for (const deploymentEnv of ALL_DEPLOYMENT_ENVS) {
      const { teeFleet } = profileFor(deploymentEnv);
      expect(teeFleet.minCapacity).toBeLessThanOrEqual(teeFleet.maxSize);
      expect(teeFleet.minCapacity).toBeGreaterThanOrEqual(1);
    }
    expect(profileFor('prod').teeFleet.minCapacity).toBeGreaterThanOrEqual(2);
  });

  // A terminating host stops being advertised but stays resolvable for this long, so on prod it must
  // outlast the longest legal sealed call or in-flight work gets cut off. Test deployment envs trade that for
  // fast redeploys: a cut-off client just re-fetches and re-seals.
  it('gives prod a drain grace that covers the longest legal request', () => {
    expect(profileFor('prod').teeFleet.drainGraceSeconds).toBeGreaterThanOrEqual(180);
    for (const deploymentEnv of TEST_DEPLOYMENT_ENVS) {
      expect(profileFor(deploymentEnv).teeFleet.drainGraceSeconds).toBeLessThan(180);
    }
  });

  it('stages services everywhere — the resolver record every deployment env signs up needs a live gateway', () => {
    for (const deploymentEnv of ALL_DEPLOYMENT_ENVS) {
      expect(profileFor(deploymentEnv).stagesServices).toBe(true);
    }
  });

  it('only deploys a test token where account abstraction is provisioned', () => {
    for (const deploymentEnv of ALL_DEPLOYMENT_ENVS) {
      const p = profileFor(deploymentEnv);
      expect(p.l1Token === 'deploy-test').toBe(p.deploysAccountAbstraction);
    }
  });

  // One schedule everywhere, so a test deployment env exercises the arithmetic a real registrant meets rather than
  // a scaled-down version of it that could hide an off-by-one. The fee is the whole fee a registration is charged
  // and the sweeping SIPA's relayer cut comes out of it, so it has to leave the funder something.
  it('charges the same registration schedule on every deployment env', () => {
    const { min, fee } = profileFor('prod').registrationSchedule;
    for (const deploymentEnv of ALL_DEPLOYMENT_ENVS) {
      const schedule = profileFor(deploymentEnv).registrationSchedule;
      expect(schedule).toEqual({ min, fee });
      expect(BigInt(schedule.fee)).toBeGreaterThan(BigInt(profileFor(deploymentEnv).fpcFundingCut));
      expect(BigInt(schedule.min)).toBeGreaterThan(0n);
    }
  });

  // Carrying the numbers and refusing to infer them are both worth having: prod's operator restates the schedule
  // and the profile is what checks the restatement.
  it('makes prod alone restate the schedule on the command line', () => {
    expect(profileFor('prod').requiresExplicitRegistrationSchedule).toBe(true);
    for (const deploymentEnv of TEST_DEPLOYMENT_ENVS) {
      expect(profileFor(deploymentEnv).requiresExplicitRegistrationSchedule).toBe(false);
    }
  });
});
