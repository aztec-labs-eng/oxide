import { describe, expect, it } from '@jest/globals';

import { profileFor } from './deployment_env_profile.js';
import type { DeploymentEnv } from './state.js';

const ALL_DEPLOYMENT_ENVS: DeploymentEnv[] = ['dev', 'staging', 'prod'];
const TEST_DEPLOYMENT_ENVS: DeploymentEnv[] = ['dev', 'staging'];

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
        l1Token: 'deploy-test',
        deploysAccountAbstraction: true,
        stagesServices: true,
        doesEns: true,
        requiresRelayer: true,
        fpcFundingCut: '250000000000000000',
        resolverLogScanWindow: 1000,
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
      l1Token: 'seeded',
      deploysAccountAbstraction: false,
      stagesServices: true,
      doesEns: false,
      requiresRelayer: false,
      fpcFundingCut: '250000000000000000',
      resolverLogScanWindow: 20,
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

  // Mainnet carries every DAI/USDC/USDT transfer, and Infura caps one `eth_getLogs` answer at 10k logs. A
  // window that fits the answer under that cap keeps the watcher out of a crash loop. The test deployment
  // envs scan one test token on Sepolia and keep the service default.
  it('scans mainnet transfer logs in a smaller window than the test deployment envs', () => {
    const prodWindow = profileFor('prod').resolverLogScanWindow;
    expect(prodWindow).toBeGreaterThan(0);
    for (const deploymentEnv of TEST_DEPLOYMENT_ENVS) {
      expect(prodWindow).toBeLessThan(profileFor(deploymentEnv).resolverLogScanWindow);
    }
  });

  it('only deploys a test token where account abstraction is provisioned', () => {
    for (const deploymentEnv of ALL_DEPLOYMENT_ENVS) {
      const p = profileFor(deploymentEnv);
      expect(p.l1Token === 'deploy-test').toBe(p.deploysAccountAbstraction);
    }
  });
});
