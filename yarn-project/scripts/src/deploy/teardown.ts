import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { Ledger } from '@oxide/deploy-lib/ledger.js';
import { HOST_OUTPUT_KEYS, L1_L2_OUTPUT_KEYS, L2_ACCOUNT_KEYS } from '@oxide/deploy-lib/state.js';

import {
  DescribeInstancesCommand,
  EC2Client,
  TerminateInstancesCommand,
  waitUntilInstanceTerminated,
} from '@aws-sdk/client-ec2';
import { createInterface } from 'node:readline/promises';

import { type TeardownArgs, parseTeardownArgs } from './cli_args.js';
import { withVersionState } from './guards.js';
import { runTerraform } from './terraform.js';

const DEFAULT_REGION = 'us-east-1';

/**
 * Tear down a version's fleet + hosts for a clean rebuild. Deletes the per-version fleet resources
 * (ASG + launch template, ALB, router service, registrar Lambda + rule, Cloud Map service) and the
 * version's relayer host (whose SQLite state dies with it) — two roots under one version prefix, so
 * two destroys — then terminates any straggler instances tagged `Name=oxide-tee-<env>-<version>-host`
 * or `Name=oxide-relayer-<env>-<version>-host`, and clears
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
 * they're host-independent. `--complete` additionally clears them and the L1 task ledger, for a from-scratch
 * redeploy of the whole version.
 */
export async function teardown(args: readonly string[]): Promise<void> {
  const a = parseTeardownArgs(args);
  const state = await withVersionState(args, {
    version: a.version,
    banner: env => `oxide teardown: env=${env} version=${a.version}${a.complete ? ' (complete)' : ''}`,
  });

  const fleet = await state.getFleet();
  const nameTags = [`oxide-tee-${state.env}-${a.version}-host`, `oxide-relayer-${state.env}-${a.version}-host`];
  const ec2 = new EC2Client({ region: DEFAULT_REGION, credentials: cliCredentialProvider() });
  const ids = (await Promise.all(nameTags.map(tag => discoverHosts(ec2, tag)))).flat();

  if (fleet || ids.length > 0) {
    console.log(
      `Will delete:${fleet ? ` fleet ${fleet.asgName} (ASG, ALB, router, registrar, Cloud Map)` : ''}` +
        `${ids.length ? ` instances ${ids.join(' ')}` : ''}`,
    );
    await confirmOrAbort(a);
  }

  // Fleet resources first: the ASG's force_delete terminates its own instances; the tag-based
  // terminate below only catches strays (or pre-fleet hosts).
  if (fleet) {
    destroyVersionStack(state.env, a.version, fleet.eifSha256);
  }
  // The relayer is a separate root under the same version prefix. Destroyed unconditionally where the
  // profile runs one: unlike the fleet there is no recorded output to test, and a destroy against a
  // root that was never applied is a no-op.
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

  // The ledger gates the L1 tasks that wrote those outputs, so it has to go with them. Left behind, the next
  // deploy would skip a task whose addresses this teardown just cleared.
  if (a.complete) {
    for (const task of await new Ledger(state).clear()) {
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

/**
 * Destroy the version's `infra/oxide/version` stack.
 *
 * Terraform evaluates every variable on a destroy even though nothing is built from them, so the
 * artifact inputs are supplied as placeholders — the EIF digest from the recorded fleet (it is the
 * one with a format validation), empty strings for the rest. Fleet sizing comes from the profile as
 * usual, so nothing here can disagree with what the apply used.
 */
function destroyVersionStack(env: string, version: string, eifSha256: string): void {
  const profile = profileFor(env as Parameters<typeof profileFor>[0]);
  runTerraform({
    root: 'version',
    env,
    version,
    action: 'destroy',
    vars: {
      env_name: env,
      version_name: version,
      instance_type: profile.teeFleet.instanceType,
      max_size: profile.teeFleet.maxSize,
      min_capacity: profile.teeFleet.minCapacity,
      router_count: profile.teeFleet.routerCount,
      drain_grace_seconds: profile.teeFleet.drainGraceSeconds,
      deregister_settle_seconds: profile.teeFleet.deregisterSettleSeconds,
      fee_juice_low_threshold: profile.teeFleet.feeJuiceLowThreshold,
      eif_s3_key: '',
      eif_sha256: eifSha256,
      bundle_s3_key: '',
      proxy_image: '',
      router_image: '',
      registrar_image: '',
    },
  });
}

/**
 * Destroy the version's `infra/relayer` stack — the relayer host, whose SQLite store dies with it.
 *
 * Its own root because the relayer belongs to the resolver unit; the state key sits under the
 * version prefix, so this is the second destroy the one teardown has to make.
 */
function destroyRelayerStack(env: string, version: string): void {
  runTerraform({
    root: 'relayer',
    env,
    version,
    action: 'destroy',
    vars: { env_name: env, version_name: version },
  });
}

async function confirmOrAbort(a: TeardownArgs): Promise<void> {
  if (a.yes || !process.stdin.isTTY) {
    return;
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
