import { EthAddress } from '@aztec/aztec.js/addresses';

import { hydrateProcessEnvFor, isAwsEnv, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/aws_env.js';
import { healthyInstanceCount } from '@oxide/deploy-lib/cloudmap.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { expectL1Success } from '@oxide/deploy-lib/l1_tx.js';
import { registerTeeInstance } from '@oxide/deploy-lib/register_instance.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { enclaveUrlFromEnv } from '@oxide/deploy-lib/tee.js';
import { fetchUnverifiedAttestation } from '@oxide/oxide-client/enclave_transport.js';
import { getPcr0Hash, hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';

import { privateKeyToAccount } from 'viem/accounts';

import {
  drainFleetToZero,
  ensureFleetFloorAlarm,
  fleetClients,
  fleetNames,
  setFleetCapacity,
  waitForInService,
} from '../fleet/fleet_infra.js';
import { runAsScript } from '../lib/entrypoint.js';
import type { StepOpts } from './cli_args.js';

/**
 * 04-register: the owner half of fleet registration, then bring the fleet up.
 *
 *   1. Approve the version's locally-measured PCR0 on the portal (owner-only, from SSM — no live
 *      enclave involved), then renounce ownership, locking the acceptable-image set. Everything a
 *      fleet instance does afterwards (cert staging, registerTee, L2 consume) is permissionless.
 *   2. Check the registrar EOA is funded — it pays every per-instance registration.
 *   3. Raise the ASG minimum to the env profile's floor. New instances freeze in Pending:Wait until
 *      the per-version registrar Lambda registers them and releases the launch hook.
 *   4. Wait until the floor is InService and Cloud Map-healthy.
 *
 * `--env local` keeps the single-enclave flow: approve the live enclave's PCR0, register it at
 * TEE_ENCLAVE_HTTP_URL, keep ownership (a persistent local portal must stay iterable).
 */

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const registrationBlockFlag = parseStringFlag(process.argv, 'registration-block');
  const registrationBlock = registrationBlockFlag !== undefined ? BigInt(registrationBlockFlag) : undefined;
  const portalAddressOverride = parseStringFlag(process.argv, 'portal');

  if (isAwsEnv(env)) {
    if (!version) {
      throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
    }
    console.log(`--env ${env}: hydrating version '${version}' config from SSM + Secrets Manager...`);
    await hydrateProcessEnvFor(env, version);
  } else if (env !== 'local') {
    throw new Error(`register_enclave: unsupported env ${env}`);
  }
  if (portalAddressOverride) {
    process.env.PORTAL_ADDRESS = portalAddressOverride;
    console.log(`Using portal address from --portal: ${portalAddressOverride}`);
  }

  const profile = profileFor(env);
  // Local runs unversioned; its state object is only threaded for the (AWS-only) PCR0 cross-check.
  const versionLabel = version ?? 'local';
  const state = VersionState.forEnv(env, versionLabel);
  const ctx = await setupContext({ l1: true, portal: true, l2Token: true, feePayment: profile.feePayment });
  const { l1Client, portal } = ctx;
  console.log(`L1 sender (portal owner): ${l1Client.account.address}`);

  if (env === 'local') {
    // Single local enclave: measure PCR0 from its live attestation, approve, register, keep owner.
    const url = enclaveUrlFromEnv();
    const { attestation } = await fetchUnverifiedAttestation(url);
    const pcr0Hash = getPcr0Hash(attestation);
    if (!(await portal.isPcr0Approved(pcr0Hash))) {
      console.log('Approving PCR0 on the portal...');
      await expectL1Success('approveTeePcr0', portal.approveTeePcr0(pcr0Hash, { waitForReceipt: true }));
    }
    await registerTeeInstance(url, { env, version: versionLabel, state, registrationBlock, ctx });
    console.log(`Done. Ops scripts will reach the enclave at ${url}.`);
    return;
  }

  const fleet = await state.getFleet();
  if (!fleet) {
    throw new Error(`no fleet for '${version}' — run the 03-enclave-fleet step first.`);
  }

  // ── Owner half: approve the locally-measured PCR0, then renounce ────────────
  const pcr0Hex = await state.getPcr0();
  if (!pcr0Hex) {
    throw new Error(`no pcr0 in SSM for '${version}' — run the 03-enclave-fleet step first.`);
  }
  const pcr0Hash = hashPcr0(Buffer.from(pcr0Hex.replace(/^0x/, ''), 'hex'));
  if (await portal.isPcr0Approved(pcr0Hash)) {
    console.log(`PCR0 ${pcr0Hex} already approved.`);
  } else {
    const owner = await portal.getOwner();
    if (!owner.equals(EthAddress.fromString(l1Client.account.address))) {
      throw new Error(
        `PCR0 ${pcr0Hex} is not approved and the portal owner is ${owner} (renounced or foreign). ` +
          'A new PCR0 on a renounced portal requires a fresh portal — deploy a new version.',
      );
    }
    console.log(`Approving locally-measured PCR0 ${pcr0Hex}...`);
    await expectL1Success('approveTeePcr0', portal.approveTeePcr0(pcr0Hash, { waitForReceipt: true }));
  }

  const currentOwner = await portal.getOwner();
  if (currentOwner.equals(EthAddress.fromString(l1Client.account.address))) {
    console.log('Renouncing portal ownership (finalizes the approved-PCR0 set)...');
    await expectL1Success('renounceOwnership', portal.renounceOwnership({ waitForReceipt: true }));
  } else {
    console.log(`Portal ownership already renounced / not held by us (owner=${currentOwner}); skipping.`);
  }

  // ── Registrar funding gate ───────────────────────────────────────────────────
  const registrarAddress = privateKeyToAccount((await state.registrarKey()) as `0x${string}`).address;
  const balance = await l1Client.getBalance({ address: registrarAddress });
  console.log(`Registrar EOA ${registrarAddress} balance: ${balance} wei`);
  if (balance === 0n) {
    throw new Error(`registrar EOA ${registrarAddress} is unfunded — it pays every instance registration.`);
  }

  // ── Bring the fleet up ───────────────────────────────────────────────────────
  //
  // Retire whatever is running first. Hosts that booted an earlier launch template hold enclaves
  // bound to an earlier image, and an enclave identity cannot be re-pointed — replacement is the only
  // way for the fleet to end up on the image this step just approved. On a fresh version there is
  // nothing to retire and this is a no-op.
  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';
  const clients = fleetClients(region);
  const names = fleetNames(env, version!);
  const retired = await drainFleetToZero(clients, names.asg, 20 * 60, console.log);
  if (retired > 0) {
    console.log(`Retired ${retired} host(s); the fleet will come back on the current launch template.`);
  }

  const shared = await state.fleetShared();
  const min = profile.teeFleet.minCapacity;
  console.log(`Raising fleet ${names.asg} minimum to ${min}...`);
  await setFleetCapacity(clients, names.asg, min);

  // From here the floor is a promise worth alarming on; 03 leaves the fleet at 0 deliberately.
  await ensureFleetFloorAlarm(clients, {
    envName: env,
    version: version!,
    asgName: names.asg,
    minCapacity: min,
    topicArn: shared.alarmsTopicArn,
  });

  await waitForInService(clients, names.asg, min, 45 * 60, console.log);

  const healthy = await healthyInstanceCount(clients.cloudMap, shared.namespaceName, names.cloudMapService);
  console.log(`Fleet up: ${healthy} enclave(s) healthy in Cloud Map.`);
  console.log(`Clients reach the fleet at ${await state.getEnclaveUrl()}.`);
}

runAsScript(import.meta.url, run);
