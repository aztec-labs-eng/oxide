import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { type PendingCutover, ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { type Env, ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import { DescribeInstancesCommand, EC2Client } from '@aws-sdk/client-ec2';

export interface ResolverLivenessSnapshot {
  liveVersion?: string;
  liveDeploymentId?: string;
  pendingCutover?: PendingCutover;
  publishedDeploymentId?: string;
  resolverAccountAddress?: string;
  resolverAccountSecretPresent?: boolean;
  sipaBroadcaster?: string;
  aztecNodeUrl?: string;
}

export function resolverLivenessIssue(state: ResolverLivenessSnapshot): string | undefined {
  if (state.pendingCutover) {
    return (
      `cutover to '${state.pendingCutover.version}' (${state.pendingCutover.deploymentId}) is pending — ` +
      'resume or roll back that cutover before applying resolver services.'
    );
  }

  if (!state.liveVersion) {
    return state.liveDeploymentId
      ? `live-deployment-id '${state.liveDeploymentId}' exists without live-version — resolver apply can reconcile it only when no service host is active.`
      : undefined;
  }

  const missing = [
    state.liveDeploymentId ? '' : 'live-deployment-id',
    state.publishedDeploymentId ? '' : 'published-manifest-deployment',
    state.resolverAccountAddress ? '' : 'resolver L2 account address',
    state.resolverAccountSecretPresent ? '' : 'resolver L2 account secret',
    state.sipaBroadcaster ? '' : 'SIPA broadcaster',
    state.aztecNodeUrl ? '' : 'Aztec node URL',
  ].filter(Boolean);
  if (missing.length > 0) {
    return `'${state.liveVersion}' is recorded live but is missing ${missing.join(', ')} — resolver apply can reconcile it only when no service host is active.`;
  }

  if (state.publishedDeploymentId !== state.liveDeploymentId) {
    return (
      `'${state.liveVersion}' is live on deployment ${state.liveDeploymentId}, but its published deployment is ` +
      `${state.publishedDeploymentId} — resolver apply can reconcile it only when no service host is active.`
    );
  }

  return undefined;
}

async function snapshotFor(resolver: ResolverState): Promise<ResolverLivenessSnapshot> {
  const [liveVersion, liveDeploymentId, pendingCutover] = await Promise.all([
    resolver.getLiveVersion(),
    resolver.getLiveDeploymentId(),
    resolver.getPendingCutover(),
  ]);
  if (!liveVersion || pendingCutover) {
    return { liveVersion, liveDeploymentId, pendingCutover };
  }

  const version = ProtocolVersionState.forEnv(resolver.env, liveVersion);
  const [publishedDeploymentId, resolverAccountAddress, resolverAccountSecret, sipaBroadcaster, aztecNodeUrl] =
    await Promise.all([
      version.getParam('published-manifest-deployment'),
      version.getL2AccountAddress('resolver'),
      version.getL2AccountSecret('resolver'),
      resolver.getSipaBroadcaster(),
      resolver.getAztecNodeUrl(),
    ]);
  return {
    liveVersion,
    liveDeploymentId,
    pendingCutover,
    publishedDeploymentId,
    resolverAccountAddress,
    resolverAccountSecretPresent: resolverAccountSecret !== undefined,
    sipaBroadcaster,
    aztecNodeUrl,
  };
}

async function activeServiceHostIds(resolver: ResolverState): Promise<string[]> {
  const ec2 = new EC2Client({ region: resolver.config.region, credentials: cliCredentialProvider() });
  const result = await ec2.send(
    new DescribeInstancesCommand({
      Filters: [
        { Name: 'tag:Name', Values: [`oxide-svc-${resolver.env}-host`] },
        { Name: 'instance-state-name', Values: ['pending', 'running', 'stopping', 'shutting-down'] },
      ],
    }),
  );
  return (result.Reservations ?? [])
    .flatMap(reservation => reservation.Instances ?? [])
    .map(instance => instance.InstanceId)
    .filter((id): id is string => id !== undefined);
}

export async function healResolverLivenessForApply(
  resolver: ResolverState,
  activeHosts: () => Promise<string[]> = () => activeServiceHostIds(resolver),
): Promise<string | undefined> {
  const snapshot = await snapshotFor(resolver);
  const issue = resolverLivenessIssue(snapshot);
  if (!issue) {
    return undefined;
  }
  if (snapshot.pendingCutover) {
    throw new Error(issue);
  }
  const hostIds = await activeHosts();
  if (hostIds.length > 0) {
    throw new Error(`${issue} Active resolver service host(s): ${hostIds.join(', ')}.`);
  }
  // A ledger migration must import these legacy SSM markers before auto-heal deletes them; a ledger
  // claim that still expects either parameter afterward will throw on an already-reconciled environment.
  await Promise.all([resolver.deleteLiveVersion(), resolver.deleteLiveDeploymentId()]);
  return issue;
}

export function preconditions(opts: { env: Env }): Precondition[] {
  const resolver = ResolverState.forEnv(opts.env);
  let pending: Promise<ResolverLivenessSnapshot> | undefined;
  const snapshot = () => (pending ??= snapshotFor(resolver));
  return [
    {
      name: 'resolver-cutover-settled',
      check: async () => {
        const state = await snapshot();
        return state.pendingCutover ? resolverLivenessIssue(state) : undefined;
      },
    },
    {
      name: 'resolver-liveness-consistent',
      severity: 'advisory',
      check: async () => {
        const state = await snapshot();
        return state.pendingCutover ? undefined : resolverLivenessIssue(state);
      },
    },
  ];
}
