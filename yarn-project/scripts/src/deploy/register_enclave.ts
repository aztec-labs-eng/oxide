import { EthAddress } from '@aztec/aztec.js/addresses';

import { routableInstanceCount } from '@oxide/deploy-lib/cloudmap.js';
import { hydrateProcessEnvFor, parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { expectL1Success } from '@oxide/deploy-lib/l1_tx.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { TEE_REGISTRY_L2_RECIPIENT, deployTeeRegistry } from '@oxide/l1-contracts';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';

import { privateKeyToAccount } from 'viem/accounts';

import {
  drainFleetToZero,
  ensureFleetFloorAlarm,
  ensureTeeRoutableAlarm,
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
 *   2. Deploy the version's TeeRegistry, pinned to that same PCR0. Enclaves register on it.
 *   3. Check the registrar EOA is funded — it pays every per-instance registration.
 *   4. Raise the ASG minimum to the deployment env profile's floor. New instances freeze in Pending:Wait until
 *      the per-version registrar Lambda registers them and releases the launch hook.
 *   5. Wait until the floor is InService and Cloud Map-healthy.
 */

export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const portalAddressOverride = parseStringFlag(process.argv, 'portal');

  if (!version) {
    throw new Error(
      `--deployment-env ${deploymentEnv} requires --version <v> (per-version SSM scope, e.g. --version v4).`,
    );
  }
  console.log(`--deployment-env ${deploymentEnv}: hydrating version '${version}' config from SSM + Secrets Manager...`);
  await hydrateProcessEnvFor(deploymentEnv, version);
  if (portalAddressOverride) {
    process.env.PORTAL_ADDRESS = portalAddressOverride;
    console.log(`Using portal address from --portal: ${portalAddressOverride}`);
  }

  const profile = profileFor(deploymentEnv);
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);
  const ctx = await setupContext({ l1: true, portal: true, l2Token: true });
  const { l1Client, portal } = ctx;
  console.log(`L1 sender (portal owner): ${l1Client.account.address}`);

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

  // ── TeeRegistry: one per version, pinned to the same PCR0 ───────────────────
  //
  // The registry fixes its PCR0 at construction. 03-enclave-fleet measures the PCR0, so this is the
  // first step that can deploy the registry.
  const recordedTeeRegistry = await state.getTeeRegistry();
  if (recordedTeeRegistry) {
    console.log(`TeeRegistry for '${version}' already deployed: ${recordedTeeRegistry}`);
  } else {
    const [certManager, nitroValidator, aztecDeployment] = await Promise.all([
      state.certManager(),
      state.nitroValidator(),
      state.getAztecDeployment(),
    ]);
    if (!aztecDeployment) {
      throw new Error(`no aztec-deployment for '${version}' — run the 01-l1 step first.`);
    }
    console.log(`Deploying the TeeRegistry for PCR0 ${pcr0Hex}...`);
    const teeRegistry = await deployTeeRegistry(l1Client, {
      pcr0Hash,
      certManager: EthAddress.fromString(certManager),
      nitroValidator: EthAddress.fromString(nitroValidator),
      registry: EthAddress.fromString(aztecDeployment.registry),
      rollupVersion: BigInt(aztecDeployment.rollupVersion),
      l2Recipient: TEE_REGISTRY_L2_RECIPIENT,
    });
    await state.setTeeRegistry(teeRegistry.address.toString());
    console.log(`Recorded TeeRegistry: ${state.versionParam('tee-registry')} = ${teeRegistry.address}`);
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
  const names = fleetNames(deploymentEnv, version);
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
    deploymentEnvName: deploymentEnv,
    version,
    asgName: names.asg,
    minCapacity: min,
    topicArn: shared.alarmsTopicArn,
  });

  await waitForInService(clients, names.asg, min, 45 * 60, console.log);

  // Only now that the fleet is up: the alarm breaches on missing data and on routable < 1, so creating
  // it before the ramp would page on every first deploy.
  await ensureTeeRoutableAlarm(clients, {
    deploymentEnvName: deploymentEnv,
    version,
    topicArn: shared.alarmsTopicArn,
    teeUnavailableMinutes: shared.teeUnavailableMinutes,
  });

  const routable = await routableInstanceCount(clients.cloudMap, shared.namespaceName, names.cloudMapService);
  console.log(`Fleet up: ${routable} enclave(s) routable in Cloud Map.`);
  console.log(`Clients reach the fleet at ${await state.getEnclaveUrl()}.`);
}

runAsScript(import.meta.url, run);
