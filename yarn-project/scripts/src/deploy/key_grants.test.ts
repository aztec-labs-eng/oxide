import { describe, expect, it } from '@jest/globals';

import { matchingWorkloadGrants, workloadGrantTargets } from './key_grants.js';

describe('retained-key workload grant cleanup', () => {
  it('loads only the exact workload roles declared by the staging registries', () => {
    expect(workloadGrantTargets('staging')).toEqual([
      {
        registry: 'protocol',
        keyId: 'deployer',
        keyAlias: 'alias/oxide-staging-deployer',
        workloadRoleArns: ['arn:aws:iam::936303389581:role/oxide-deploy-staging'],
      },
      {
        registry: 'resolver',
        keyId: 'deployer',
        keyAlias: 'alias/oxide-staging-resolver-deployer',
        workloadRoleArns: ['arn:aws:iam::936303389581:role/oxide-resolver-deploy-staging'],
      },
      {
        registry: 'resolver',
        keyId: 'resolver-record-owner',
        keyAlias: 'alias/oxide-staging-resolver-record-owner',
        workloadRoleArns: ['arn:aws:iam::936303389581:role/oxide-resolver-deploy-staging'],
      },
    ]);
  });

  it('selects exact workload principals without touching human or GitHub grants', () => {
    const workload = 'arn:aws:iam::936303389581:role/oxide-deploy-staging';
    expect(
      matchingWorkloadGrants(
        [
          { GrantId: 'workload', GranteePrincipal: workload, Name: 'workload' },
          {
            GrantId: 'human',
            GranteePrincipal: 'arn:aws:iam::936303389581:role/oxide-staging-signer-ops',
            Name: 'human',
          },
          {
            GrantId: 'github',
            GranteePrincipal: 'arn:aws:iam::936303389581:role/oxide-staging-github',
            Name: 'github',
          },
        ],
        [workload],
      ).map(grant => grant.GrantId),
    ).toEqual(['workload']);
  });

  it('refuses an unidentifiable matching grant', () => {
    const workload = 'arn:aws:iam::936303389581:role/oxide-deploy-staging';
    expect(() => matchingWorkloadGrants([{ GranteePrincipal: workload }], [workload])).toThrow('without a grant ID');
  });
});
