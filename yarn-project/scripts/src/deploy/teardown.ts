import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { HOST_OUTPUT_KEYS, L1_L2_OUTPUT_KEYS, L2_ACCOUNT_KEYS } from '@oxide/deploy-lib/state.js';

import {
  DescribeInstancesCommand,
  EC2Client,
  TerminateInstancesCommand,
  waitUntilInstanceTerminated,
} from '@aws-sdk/client-ec2';
import { createInterface } from 'node:readline/promises';

import { deleteRegisterAlarms, fleetClients, fleetExists, fleetNames } from '../fleet/fleet_infra.js';
import { destroyVersionInfra, resolveVersionInfraTarget } from '../fleet/version_infra.js';
import { type TeardownArgs, parseTeardownArgs } from './cli_args.js';
import { requireTools, withVersionState } from './guards.js';
import { readVersionLiveness, teardownBlockers } from './version_liveness.js';

const DEFAULT_REGION = 'us-east-1';

/**
 * Tear down a version's fleet + hosts for a clean rebuild. Destroys the per-version fleet root
 * (`infra/version`: ASG + launch template, ALB, router service, registrar Lambda + rule, Cloud Map
 * service, alarms) and the 04-register alarms beside it, then
 * terminates any straggler instances tagged `Name=oxide-tee-<deployment-env>-<version>-host` and the
 * `Name=oxide-relayer-<deployment-env>-<version>-host` relayer (whose SQLite state dies with it), and clears
 * the fleet-derived version SSM outputs (enclave-url, pcr0, fleet) so the next deploy re-creates the
 * fleet instead of treating the dead one as live. Orphaned L1 TEE registrations are harmless — their
 * keys died with enclave memory. The version's relayer key + address are seed inputs and survive
 * teardown, so a redeploy reuses the same funded signer.
 *
 * Also clears the version's L2 operator (SSM params + the on-disk `.accounts` file) so the next deploy
 * redeploys a fresh one. This is required, not just tidy: the deploy uses an ephemeral PXE, which
 * cannot recover a prior-run account's signing_public_key note from chain, so reusing the operator
 * would fail register with "Failed to get a note". A fresh operator is deployed in-run.
 *
 * Standard teardown leaves the L1/L2 outputs (portal, l2-token, verifiers, aztec-deployment) in place —
 * they're host-independent. `--complete` additionally clears them, for a from-scratch redeploy of
 * the whole version.
 *
 * A routed or advertised version is refused: one whose pool the deployment env's resolver record names, or whose
 * portal or label the published manifest lists. The exits are the cutover to another version and the manifest
 * removal. This guard reads routing and publication; it does not show that the version's deposits have settled.
 */
export async function teardown(args: readonly string[]): Promise<void> {
  const a = parseTeardownArgs(args);
  requireTools(['terraform']);
  const state = await withVersionState(args, {
    version: a.version,
    banner: deploymentEnv =>
      `oxide teardown: deploymentEnv=${deploymentEnv} version=${a.version}${a.complete ? ' (complete)' : ''}`,
  });

  // What routes to the version and what advertises it is read from the chain and the published manifest, never from
  // a marker: the resolver record routes registrations and resolution to a pool, and the manifest tells wallets which
  // portals exist. Neither read shows that the version's deposits have settled.
  const envState = DeploymentEnvState.forDeploymentEnv(state.deploymentEnv);
  const assertNotLive = async (): Promise<void> => {
    const [pool, portal] = await Promise.all([state.getPool(), state.getPortal()]);
    const liveness = await readVersionLiveness(envState, { manifestKey: `${state.deploymentEnv}.v4.json` });
    const blockers = teardownBlockers(liveness, { version: a.version, pool, portal });
    if (blockers.length > 0) {
      throw new Error(
        `'${a.version}' is live on ${state.deploymentEnv}: ${blockers.join(' Also, ')} Nothing was destroyed.`,
      );
    }
  };
  await assertNotLive();
  console.log(`'${a.version}' is not routed to or advertised by ${state.deploymentEnv}.`);

  const clients = fleetClients(DEFAULT_REGION);
  const names = fleetNames(state.deploymentEnv, a.version);
  // The record is a row; what exists under the fleet's names is the fact a destroy acts on. A row
  // without resources is the leftover of an interrupted teardown and only needs the record cleanup.
  const fleetLive = await fleetExists(clients, names);
  const nameTags = [
    `oxide-tee-${state.deploymentEnv}-${a.version}-host`,
    `oxide-relayer-${state.deploymentEnv}-${a.version}-host`,
  ];
  const ec2 = new EC2Client({ region: DEFAULT_REGION, credentials: cliCredentialProvider() });
  const ids = (await Promise.all(nameTags.map(tag => discoverHosts(ec2, tag)))).flat();
  const keys: string[] = [...HOST_OUTPUT_KEYS, ...L2_ACCOUNT_KEYS];
  if (a.complete) {
    keys.push(...L1_L2_OUTPUT_KEYS);
  }
  console.log(
    `Will delete:${fleetLive ? ` fleet ${names.asg} (ASG, ALB, router, registrar, Cloud Map, alarms)` : ''}` +
      `${ids.length ? ` instances ${ids.join(' ')}` : ''}, and clear the version records ${keys.join(', ')} ` +
      'and the local L2 account files.',
  );
  await confirmOrAbort(a);
  // The facts above are a snapshot; a cutover or a publish can land while the prompt waits.
  await assertNotLive();

  // Fleet resources first: the ASG force-delete terminates its own instances; the tag-based
  // terminate below only catches strays (or pre-fleet hosts). The 04-register alarms go before any
  // destructive work so nothing pages mid-teardown; the root's own alarms go with the root.
  await deleteRegisterAlarms(clients, state.deploymentEnv, a.version);
  const target = await resolveVersionInfraTarget(state.deploymentEnv, a.version, DEFAULT_REGION);
  const destroyed = destroyVersionInfra(target, profileFor(state.deploymentEnv).teeFleet, {
    liveElsewhere: fleetLive,
    log: console.log,
  });
  console.log(destroyed ? `  destroyed fleet ${names.asg}` : `  no fleet under ${names.asg}`);
  await terminateHosts(ec2, ids);

  // Clear the host-derived outputs (so the enclave step re-stages) and the version's L2 accounts (so
  // the next deploy provisions fresh ones). `--complete` also clears the host-independent L1/L2 outputs.
  for (const name of await state.clearVersionParams(keys)) {
    console.log(`cleared ${name}`);
  }

  // The on-disk .accounts/ files would shadow the fresh deploy the same way the SSM params do.
  for (const alias of [`operator-${a.version}`, `resolver-${a.version}`]) {
    if (accountStore.remove(alias)) {
      console.log(`cleared .accounts/${alias}.json`);
    }
  }

  console.log(`Teardown complete for '${a.version}'.`);
}

async function confirmOrAbort(a: TeardownArgs): Promise<void> {
  if (a.yes) {
    return;
  }
  if (!process.stdin.isTTY) {
    throw new Error(`no terminal to confirm the teardown of '${a.version}'; pass --yes to proceed without a prompt.`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const reply = await rl.question(`Tear down '${a.version}'? Type '${a.version}' to proceed: `);
    if (reply !== a.version) {
      throw new Error(`aborted (got '${reply}').`);
    }
  } finally {
    rl.close();
  }
}

async function terminateHosts(ec2: EC2Client, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) {
    console.log('No stray hosts to terminate.');
    return;
  }
  // The ASG delete may have terminated some of these already; re-filter to still-alive ids.
  await ec2.send(new TerminateInstancesCommand({ InstanceIds: [...ids] })).catch(err => {
    if ((err as { name?: string }).name !== 'InvalidInstanceID.NotFound') {
      throw err;
    }
  });
  await waitUntilInstanceTerminated({ client: ec2, maxWaitTime: 300 }, { InstanceIds: [...ids] }).catch(() => {});
  console.log('Terminated.');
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
