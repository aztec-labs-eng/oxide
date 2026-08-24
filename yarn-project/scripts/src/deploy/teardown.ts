import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { confirmPhrase } from '@oxide/deploy-lib/approval.js';
import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { environmentFor } from '@oxide/deploy-lib/environment_config.js';
import { protocolLedger } from '@oxide/deploy-lib/ledger.js';
import { HOST_OUTPUT_KEYS, L1_L2_OUTPUT_KEYS, L2_ACCOUNT_KEYS } from '@oxide/deploy-lib/state.js';

import {
  DescribeInstancesCommand,
  EC2Client,
  TerminateInstancesCommand,
  waitUntilInstanceTerminated,
} from '@aws-sdk/client-ec2';

import { type TeardownArgs, parseTeardownArgs } from './cli_args.js';
import { withProtocolVersionState } from './guards.js';
import { runTerraform } from './terraform.js';

export async function teardown(args: readonly string[]): Promise<void> {
  const a = parseTeardownArgs(args);
  const state = await withProtocolVersionState(args, {
    version: a.version,
    banner: env => `oxide protocol teardown: env=${env} version=${a.version}${a.complete ? ' (complete)' : ''}`,
  });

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
  const keys: string[] = [...HOST_OUTPUT_KEYS, ...L2_ACCOUNT_KEYS];
  if (a.complete) {
    keys.push(...L1_L2_OUTPUT_KEYS);
  }
  for (const name of await state.clearVersionParams(keys)) {
    console.log(`cleared ${name}`);
  }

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
