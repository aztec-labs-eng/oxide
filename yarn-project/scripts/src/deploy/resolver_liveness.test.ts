import type { ResolverState } from '@oxide/deploy-lib/resolver_state.js';

import { describe, expect, it } from '@jest/globals';

import {
  type ResolverLivenessSnapshot,
  healResolverLivenessForApply,
  preconditions,
  resolverLivenessIssue,
} from './resolver_liveness.js';

const complete = (): ResolverLivenessSnapshot => ({
  liveVersion: 'v1',
  liveDeploymentId: 'staging-oxide-v1-20260825t040735068z',
  publishedDeploymentId: 'staging-oxide-v1-20260825t040735068z',
  resolverAccountAddress: '0x01',
  resolverAccountSecretPresent: true,
  sipaBroadcaster: '0x02',
  aztecNodeUrl: 'https://node.example',
});

describe('resolver liveness consistency', () => {
  it('accepts a fully down environment', () => {
    expect(resolverLivenessIssue({})).toBeUndefined();
  });

  it('accepts a complete live tuple', () => {
    expect(resolverLivenessIssue(complete())).toBeUndefined();
  });

  it('rejects a deployment id without a live version', () => {
    expect(resolverLivenessIssue({ liveDeploymentId: 'deployment-1' })).toMatch(/without live-version/);
  });

  it('rejects every pending cutover', () => {
    expect(
      resolverLivenessIssue({
        ...complete(),
        pendingCutover: { version: 'v2', deploymentId: 'deployment-2' },
      }),
    ).toMatch(/cutover to 'v2'.*is pending/);
  });

  it('reports every missing member of a live tuple', () => {
    expect(resolverLivenessIssue({ liveVersion: 'v1' })).toBe(
      "'v1' is recorded live but is missing live-deployment-id, published-manifest-deployment, " +
        'resolver L2 account address, resolver L2 account secret, SIPA broadcaster, Aztec node URL — ' +
        'resolver apply can reconcile it only when no service host is active.',
    );
  });

  it('rejects a live deployment differing from publication', () => {
    expect(resolverLivenessIssue({ ...complete(), publishedDeploymentId: 'deployment-2' })).toMatch(
      /live on deployment .*but its published deployment is deployment-2/,
    );
  });

  it('does not include resolver account secret material in failures', () => {
    const issue = resolverLivenessIssue({ ...complete(), resolverAccountSecretPresent: false });
    expect(issue).toMatch(/resolver L2 account secret/);
    expect(issue).not.toContain('secret-value');
  });

  it('warns for repairable liveness while keeping pending cutover blocking', () => {
    const checks = preconditions({ env: 'staging' });
    expect(checks.find(check => check.name === 'resolver-liveness-consistent')?.severity).toBe('advisory');
    expect(checks.find(check => check.name === 'resolver-cutover-settled')?.severity).toBeUndefined();
  });

  it('clears orphaned liveness when no service host is active', async () => {
    const deleted: string[] = [];
    const state = {
      env: 'staging',
      getLiveVersion: () => Promise.resolve(undefined),
      getLiveDeploymentId: () => Promise.resolve('deployment-1'),
      getPendingCutover: () => Promise.resolve(undefined),
      deleteLiveVersion: () => Promise.resolve(deleted.push('version') > 0),
      deleteLiveDeploymentId: () => Promise.resolve(deleted.push('deployment') > 0),
    } as unknown as ResolverState;
    await expect(healResolverLivenessForApply(state, () => Promise.resolve([]))).resolves.toMatch(
      /without live-version/,
    );
    expect(deleted).toEqual(['version', 'deployment']);
  });

  it('refuses to heal while a service host is active', async () => {
    const state = {
      env: 'staging',
      getLiveVersion: () => Promise.resolve(undefined),
      getLiveDeploymentId: () => Promise.resolve('deployment-1'),
      getPendingCutover: () => Promise.resolve(undefined),
    } as unknown as ResolverState;
    await expect(healResolverLivenessForApply(state, () => Promise.resolve(['i-live']))).rejects.toThrow(/i-live/);
  });

  it('refuses to heal a pending cutover without probing hosts', async () => {
    const state = {
      env: 'staging',
      getLiveVersion: () => Promise.resolve('v1'),
      getLiveDeploymentId: () => Promise.resolve('deployment-1'),
      getPendingCutover: () => Promise.resolve({ version: 'v2', deploymentId: 'deployment-2' }),
    } as unknown as ResolverState;
    let probed = false;
    await expect(
      healResolverLivenessForApply(state, () => {
        probed = true;
        return Promise.resolve([]);
      }),
    ).rejects.toThrow(/cutover to 'v2'/);
    expect(probed).toBe(false);
  });
});
