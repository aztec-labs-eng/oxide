import type { Env } from './state.js';

export interface EnvProfile {
  env: Env;
  l1Token: 'deploy-test' | 'seeded';
  domainOwner: 'supplied' | 'generated';
  deploysAccountAbstraction: boolean;
  doesEns: boolean;
  requiresRelayer: boolean;
  fpcFundingCut: string;
  teeFleet: {
    instanceType: string;
    minCapacity: number;
    maxSize: number;
    routerCount: number;
    drainGraceSeconds: number;
    deregisterSettleSeconds: number;
    feeJuiceLowThreshold: number;
  };
}

const PROFILES: Record<Env, EnvProfile> = {
  dev: {
    env: 'dev',
    l1Token: 'deploy-test',
    domainOwner: 'generated',
    deploysAccountAbstraction: true,
    doesEns: true,
    requiresRelayer: true,
    fpcFundingCut: '250000000000000000',
    teeFleet: {
      instanceType: 'c5.xlarge',
      minCapacity: 1,
      maxSize: 4,
      routerCount: 1,
      drainGraceSeconds: 30,
      deregisterSettleSeconds: 0,
      feeJuiceLowThreshold: 10,
    },
  },
  staging: {
    env: 'staging',
    l1Token: 'deploy-test',
    domainOwner: 'supplied',
    deploysAccountAbstraction: true,
    doesEns: true,
    requiresRelayer: true,
    fpcFundingCut: '250000000000000000',
    teeFleet: {
      instanceType: 'c5.xlarge',
      minCapacity: 1,
      maxSize: 4,
      routerCount: 1,
      drainGraceSeconds: 30,
      deregisterSettleSeconds: 0,
      feeJuiceLowThreshold: 10,
    },
  },
  prod: {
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
      maxSize: 6,
      routerCount: 2,
      drainGraceSeconds: 240,
      deregisterSettleSeconds: 30,
      feeJuiceLowThreshold: 10,
    },
  },
};

export function profileFor(env: Env): EnvProfile {
  return PROFILES[env];
}
