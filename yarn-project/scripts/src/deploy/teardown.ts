import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { confirmPhrase } from '@oxide/deploy-lib/approval.js';
import { removeAllInstances } from '@oxide/deploy-lib/cloudmap.js';
import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { environmentFor } from '@oxide/deploy-lib/environment_config.js';
import { protocolLedger } from '@oxide/deploy-lib/ledger.js';
import { type PendingCutover, ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { HOST_OUTPUT_KEYS, L1_L2_OUTPUT_KEYS, L2_ACCOUNT_KEYS } from '@oxide/deploy-lib/state.js';

import {
  DescribeInstancesCommand,
  EC2Client,
  TerminateInstancesCommand,
  waitUntilInstanceTerminated,
} from '@aws-sdk/client-ec2';
import { ServiceDiscoveryClient } from '@aws-sdk/client-servicediscovery';
import { GetCommandInvocationCommand, SSMClient, SendCommandCommand } from '@aws-sdk/client-ssm';

import { type TeardownArgs, parseTeardownArgs } from './cli_args.js';
import { assertEnvironmentDestroyAllowed } from './environment_destroy.js';
import { withProtocolVersionState } from './guards.js';
import { retireVersionPublication } from './steps/publish_manifest.js';
import { runTerraform } from './terraform.js';

export async function teardown(args: readonly string[]): Promise<void> {
  const a = parseTeardownArgs(args);
  const state = await withProtocolVersionState(args, {
    version: a.version,
    banner: env => `oxide protocol teardown: env=${env} version=${a.version}${a.complete ? ' (complete)' : ''}`,
  });
  if (a.environmentDestroy) {
    if (process.env.OXIDE_ENV_DESTROY_CHILD !== '1') {
      throw new Error('--environment-destroy can only be invoked by `oxide env destroy`. Nothing was changed.');
    }
    assertEnvironmentDestroyAllowed(state.env);
  }

  // A pending fee-juice claim is bridged funds whose only spend path is the stored claim secret, and
  // its L1→L2 message names an L2 account this teardown clears — the next deploy would resume the
  // claim for a fresh account and wedge on the recipient mismatch.
  for (const role of ['operator', 'resolver'] as const) {
    const claims = state.claimStore(role);
    if (await claims.get()) {
      throw new Error(
        `'${a.version}' has a pending fee-juice claim at ${claims.location}. Claim it first ` +
          `(deploy:ensure-l2-account --env ${state.env} --version ${a.version} --role ${role}), or delete the ` +
          'parameter to abandon the bridged funds, then re-run teardown. Nothing was destroyed.',
      );
    }
  }

  const resolverState = ResolverState.forEnv(state.env);
  const [liveVersion, liveDeploymentId, pendingCutover, publishedDeploymentId] = await Promise.all([
    resolverState.getLiveVersion(),
    resolverState.getLiveDeploymentId(),
    resolverState.getPendingCutover(),
    state.getParam('published-manifest-deployment'),
  ]);
  const liveness = { liveVersion, liveDeploymentId, pendingCutover, publishedDeploymentId };
  assertVersionMayBeTornDown(liveness, a.version, a.environmentDestroy);

  const fleet = await state.getFleet();
  const nameTags = [`oxide-tee-${state.env}-${a.version}-host`, `oxide-relayer-${state.env}-${a.version}-host`];
  const ec2 = new EC2Client({ region: environmentFor(state.env).aws.region, credentials: cliCredentialProvider() });
  const ids = (await Promise.all(nameTags.map(tag => discoverHosts(ec2, tag)))).flat();

  console.log(
    `Will destroy the '${a.version}' protocol stack` +
      `${fleet ? ` (fleet ${fleet.asgName}: ASG, ALB, router, registrar, Cloud Map)` : ''}` +
      `${ids.length ? ` and instances ${ids.join(' ')}` : ''}`,
  );
  await confirmOrAbort(a);

  // Retirement is the first irreversible-looking phase: if it fails, every serving resource still
  // stands. It removes only current.<release>, moves that ID into history, and never deletes immutable
  // release/deployment documents. An already-retired release is an idempotent no-op.
  await retireVersionPublication({ env: state.env, version: a.version });

  // A standalone teardown cannot reach an active version (guard above). Environment destroy has no
  // successor, so stop its watcher before clearing both operational liveness markers.
  if (a.environmentDestroy && versionHasLivenessReference(liveness, a.version)) {
    await quiesceResolverWatcher(resolverState, ec2);
    await Promise.all([
      resolverState.deleteLiveVersion(),
      resolverState.deleteLiveDeploymentId(),
      resolverState.deletePendingCutover(),
    ]);
    console.log(`cleared resolver liveness (${a.version})`);
  }

  // The host drain agent normally removes each record. Explicitly empty the service as the ordered
  // teardown boundary; Terraform's force_destroy is a backstop when the SSM fleet handle is absent.
  if (fleet) {
    const cloudMap = new ServiceDiscoveryClient({
      region: environmentFor(state.env).aws.region,
      credentials: cliCredentialProvider(),
    });
    const removed = await removeAllInstances(cloudMap, fleet.cloudMapServiceId);
    console.log(`Deregistered ${removed} Cloud Map instance(s) from ${fleet.cloudMapServiceId}.`);
  } else {
    console.log('No fleet handle recorded; Terraform force_destroy will clean any remaining Cloud Map instances.');
  }

  // Fleet resources first: the ASG's force_delete terminates its own instances; the tag-based
  // terminate below only catches strays (or pre-fleet hosts). The stack destroy is NOT gated on the
  // fleet handle — the handle is written after the apply, so a run that died between them leaves a
  // stack with no handle, and Terraform state (not SSM) is what knows whether one stands.
  destroyVersionStack(state.env, a.version, fleet?.eifSha256 ?? '0'.repeat(64));
  if (profileFor(state.env).requiresRelayer) {
    destroyRelayerStack(state.env, a.version);
  }
  await terminateHosts(ec2, ids);

  // Clear the host-derived outputs (so the enclave step re-stages) and the version's L2 accounts (so
  // the next deploy provisions fresh ones). `--complete` also clears the host-independent L1/L2 outputs.
  const keys: string[] = [...HOST_OUTPUT_KEYS, ...L2_ACCOUNT_KEYS, 'fpc-funding-start-block'];
  if (a.complete) {
    keys.push(...L1_L2_OUTPUT_KEYS);
  }
  for (const name of await state.clearVersionParams(keys)) {
    console.log(`cleared ${name}`);
  }
  await Promise.all([
    state.deleteParam('published-manifest-deployment'),
    state.deleteParam('pending-manifest-deployment'),
  ]);

  if (a.complete) {
    for (const task of await protocolLedger(state).clear()) {
      console.log(`cleared ledger/${task}`);
    }
  }

  // The on-disk .accounts/ files would shadow the fresh deploy the same way the SSM params do.
  for (const alias of [`operator-${a.version}`, `resolver-${a.version}`]) {
    if (accountStore.remove(alias)) {
      console.log(`cleared .accounts/${alias}.json`);
    }
  }

  console.log(`Teardown complete for '${a.version}'.`);
}

/** The active version cannot be reset while the environment remains live. `env destroy` is the only
 * caller allowed through, and it quiesces the watcher before the live marker is removed. */
export interface VersionLiveness {
  liveVersion?: string;
  liveDeploymentId?: string;
  pendingCutover?: PendingCutover;
  publishedDeploymentId?: string;
}

export function versionHasLivenessReference(liveness: VersionLiveness, version: string): boolean {
  return (
    liveness.liveVersion === version ||
    (!!liveness.publishedDeploymentId && liveness.liveDeploymentId === liveness.publishedDeploymentId) ||
    liveness.pendingCutover?.version === version ||
    (!!liveness.publishedDeploymentId && liveness.pendingCutover?.deploymentId === liveness.publishedDeploymentId)
  );
}

export function assertVersionMayBeTornDown(
  liveness: VersionLiveness,
  version: string,
  environmentDestroy: boolean,
): void {
  if (versionHasLivenessReference(liveness, version) && !environmentDestroy) {
    throw new Error(
      `'${version}' is referenced by the resolver's active or pending cutover state. ` +
        `Cut over to another standing version before teardown. ` +
        `For the last version, use \`oxide env destroy --env <e> --version ${version}\`, which stops the watcher ` +
        'and retires the environment explicitly. Nothing was destroyed.',
    );
  }
}

async function quiesceResolverWatcher(state: ResolverState, ec2: EC2Client): Promise<void> {
  const staged = await state.getStagedServices();
  if (!staged) {
    console.log('No staged resolver services host; the watcher is already absent.');
    return;
  }
  const instanceId = staged.serviceHostInstanceId;
  const region = environmentFor(state.env).aws.region;
  const ssm = new SSMClient({ region, credentials: cliCredentialProvider() });
  console.log(`Stopping resolver watcher on ${instanceId} before retiring the active version...`);
  let commandId: string | undefined;
  try {
    const sent = await ssm.send(
      new SendCommandCommand({
        DocumentName: 'AWS-RunShellScript',
        InstanceIds: [instanceId],
        Comment: `oxide env destroy: stop resolver watcher on ${state.env}`,
        Parameters: {
          commands: [
            'sudo systemctl stop oxide-resolver-watcher 2>/dev/null || true',
            'sudo systemctl disable oxide-resolver-watcher 2>/dev/null || true',
            'sudo docker rm -f oxide-resolver-watcher 2>/dev/null || true',
          ],
        },
      }),
    );
    commandId = sent.Command?.CommandId;
  } catch (err) {
    if (await instanceIsAbsentOrStopped(ec2, instanceId)) {
      console.log(`Resolver host ${instanceId} is absent or stopped; the watcher is quiesced.`);
      return;
    }
    throw err;
  }
  if (!commandId) {
    throw new Error(`SSM returned no command id while stopping the resolver watcher on ${instanceId}.`);
  }
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const result = await ssm.send(new GetCommandInvocationCommand({ CommandId: commandId, InstanceId: instanceId }));
      if (result.Status === 'Success') {
        console.log(`Resolver watcher stopped on ${instanceId}.`);
        return;
      }
      if (result.Status && ['Cancelled', 'Cancelling', 'Failed', 'TimedOut'].includes(result.Status)) {
        throw new Error(
          `stopping resolver watcher on ${instanceId} failed (${result.Status}): ${result.StandardErrorContent ?? ''}`,
        );
      }
    } catch (err) {
      if ((err as { name?: string }).name !== 'InvocationDoesNotExist') {
        throw err;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 5_000));
  }
  throw new Error(`resolver watcher stop command ${commandId} did not finish within 10 minutes.`);
}

async function instanceIsAbsentOrStopped(ec2: EC2Client, instanceId: string): Promise<boolean> {
  try {
    const result = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
    const state = result.Reservations?.[0]?.Instances?.[0]?.State?.Name;
    return !state || ['stopped', 'stopping', 'shutting-down', 'terminated'].includes(state);
  } catch (err) {
    if ((err as { name?: string }).name === 'InvalidInstanceID.NotFound') {
      return true;
    }
    throw err;
  }
}

function destroyVersionStack(env: string, version: string, eifSha256: string): void {
  const profile = profileFor(env as Parameters<typeof profileFor>[0]);
  runTerraform({
    root: 'protocol',
    env,
    version,
    action: 'destroy',
    // prettier-ignore
    vars: {
      'env_name': env,
      'version_name': version,
      'instance_type': profile.teeFleet.instanceType,
      'max_size': profile.teeFleet.maxSize,
      'min_capacity': profile.teeFleet.minCapacity,
      'router_count': profile.teeFleet.routerCount,
      'drain_grace_seconds': profile.teeFleet.drainGraceSeconds,
      'deregister_settle_seconds': profile.teeFleet.deregisterSettleSeconds,
      'fee_juice_low_threshold': profile.teeFleet.feeJuiceLowThreshold,
      'eif_s3_key': '',
      'eif_sha256': eifSha256,
      'bundle_s3_key': '',
      'proxy_image': '',
      'router_image': '',
      'registrar_image': '',
    },
  });
}

function destroyRelayerStack(env: string, version: string): void {
  runTerraform({
    root: 'relayer',
    env,
    version,
    action: 'destroy',
    // prettier-ignore
    vars: { 'env_name': env, 'version_name': version },
  });
}

async function confirmOrAbort(a: TeardownArgs): Promise<void> {
  if (a.yes) {
    return;
  }
  await confirmPhrase(`Tear down '${a.version}'?`, a.version);
}

async function terminateHosts(ec2: EC2Client, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) {
    console.log('No stray hosts to terminate.');
    return;
  }
  // The ASG delete may have terminated some of these already; NotFound means every id is gone.
  await ec2.send(new TerminateInstancesCommand({ InstanceIds: [...ids] })).catch(err => {
    if ((err as { name?: string }).name !== 'InvalidInstanceID.NotFound') {
      throw err;
    }
  });
  try {
    await waitUntilInstanceTerminated({ client: ec2, maxWaitTime: 300 }, { InstanceIds: [...ids] });
    console.log('Terminated.');
  } catch {
    console.log(`WARNING: ${ids.join(' ')} did not reach 'terminated' within 5m — check them before redeploying.`);
  }
}

/** Instance ids tagged `Name=<nameTag>` in any non-terminated state. */
async function discoverHosts(ec2: EC2Client, nameTag: string): Promise<string[]> {
  const res = await ec2.send(
    new DescribeInstancesCommand({
      Filters: [
        { Name: 'tag:Name', Values: [nameTag] },
        { Name: 'instance-state-name', Values: ['pending', 'running', 'stopping', 'stopped', 'shutting-down'] },
      ],
    }),
  );
  const ids: string[] = [];
  for (const reservation of res.Reservations ?? []) {
    for (const instance of reservation.Instances ?? []) {
      if (instance.InstanceId) {
        ids.push(instance.InstanceId);
      }
    }
  }
  return ids;
}
