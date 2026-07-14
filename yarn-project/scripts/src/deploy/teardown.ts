import {
  DescribeInstancesCommand,
  EC2Client,
  TerminateInstancesCommand,
  waitUntilInstanceTerminated,
} from '@aws-sdk/client-ec2';
import { createInterface } from 'node:readline/promises';

import * as accountStore from '../lib/account_store.js';
import { cliCredentialProvider } from '../lib/credentials.js';
import { HOST_OUTPUT_KEYS, L1_L2_OUTPUT_KEYS, L2_ACCOUNT_KEYS } from '../lib/state.js';
import { type TeardownArgs, parseTeardownArgs } from './cli_args.js';
import { withVersionState } from './guards.js';

const DEFAULT_REGION = 'us-east-1';

/**
 * Tear down a version's hosts for a clean rebuild. Terminates the per-version instances tagged
 * `Name=oxide-tee-<env>-<version>-host` (the Nitro host) and `Name=oxide-relayer-<env>-<version>-host`
 * (the version's relayer, whose SQLite state dies with it), and clears the host-derived version SSM
 * outputs (enclave-url, pcr0) so the next deploy re-launches + re-stages instead of treating the dead
 * host as live. The version's relayer key + address are seed inputs and survive teardown, so a
 * redeploy reuses the same funded signer.
 *
 * Also clears the version's L2 operator (SSM params + the local `.accounts` file) so the next deploy
 * redeploys a fresh one. This is required, not just tidy: the deploy uses an ephemeral PXE, which
 * cannot recover a prior-run account's signing_public_key note from chain, so reusing the operator
 * would fail register with "Failed to get a note". A fresh operator is deployed in-run.
 *
 * Standard teardown leaves the L1/L2 outputs (portal, l2-token, verifiers, aztec-deployment) in place —
 * they're host-independent. `--complete` additionally clears them, for a from-scratch redeploy of
 * the whole version.
 */
export async function teardown(args: readonly string[]): Promise<void> {
  const a = parseTeardownArgs(args);
  const state = await withVersionState(args, {
    version: a.version,
    banner: env => `oxide teardown: env=${env} version=${a.version}${a.complete ? ' (complete)' : ''}`,
  });

  const nameTags = [`oxide-tee-${state.env}-${a.version}-host`, `oxide-relayer-${state.env}-${a.version}-host`];
  const ec2 = new EC2Client({ region: DEFAULT_REGION, credentials: cliCredentialProvider() });
  await terminateHosts(ec2, nameTags, a);

  // Clear the host-derived outputs (so the enclave step re-stages) and the version's L2 accounts (so
  // the next deploy provisions fresh ones). `--complete` also clears the host-independent L1/L2 outputs.
  const keys: string[] = [...HOST_OUTPUT_KEYS, ...L2_ACCOUNT_KEYS];
  if (a.complete) {
    keys.push(...L1_L2_OUTPUT_KEYS);
  }
  for (const name of await state.clearVersionParams(keys)) {
    console.log(`cleared ${name}`);
  }

  // The local account files would shadow the fresh deploy the same way the SSM params do.
  for (const alias of [`operator-${a.version}`, `resolver-${a.version}`]) {
    if (accountStore.remove(alias)) {
      console.log(`cleared .accounts/${alias}.json`);
    }
  }

  console.log(`Teardown complete for '${a.version}'.`);
}

async function terminateHosts(ec2: EC2Client, nameTags: readonly string[], a: TeardownArgs): Promise<void> {
  const ids = (await Promise.all(nameTags.map(tag => discoverHosts(ec2, tag)))).flat();
  if (ids.length === 0) {
    console.log(`No host tagged ${nameTags.join(' / ')} to terminate.`);
    return;
  }
  console.log(`Will terminate: ${ids.join(' ')}`);
  if (!a.yes && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const reply = await rl.question(`Terminate the '${a.version}' host(s)? Type '${a.version}' to proceed: `);
      if (reply !== a.version) {
        throw new Error(`aborted (got '${reply}').`);
      }
    } finally {
      rl.close();
    }
  }
  await ec2.send(new TerminateInstancesCommand({ InstanceIds: ids }));
  await waitUntilInstanceTerminated({ client: ec2, maxWaitTime: 300 }, { InstanceIds: ids });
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
