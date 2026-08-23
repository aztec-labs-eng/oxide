import { EthAddress } from '@aztec/aztec.js/addresses';

import { routableInstanceCount } from '@oxide/deploy-lib/cloudmap.js';
import { signingAddress } from '@oxide/deploy-lib/deployer_account.js';
import { hydrateProcessEnvFor, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { isUnfunded } from '@oxide/deploy-lib/funding.js';
import { expectL1Success } from '@oxide/deploy-lib/l1_tx.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';

import {
  drainFleetToZero,
  fleetClients,
  fleetNames,
  setFleetCapacity,
  waitForInService,
} from '../../fleet/fleet_infra.js';
import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

/**
 * fleet-launch: the owner half of fleet registration, then bring the fleet up.
 *
 *   1. Approve the version's locally-measured PCR0 on the portal (owner-only, from SSM — no live
 *      enclave involved), then renounce ownership, locking the acceptable-image set. Everything a
 *      fleet instance does afterwards (cert staging, registerTee, L2 consume) is permissionless.
 *   2. Check the registrar EOA is funded — it pays every per-instance registration.
 *   3. Raise the ASG minimum to the env profile's floor. New instances freeze in Pending:Wait until
 *      the per-version registrar Lambda registers them and releases the launch hook.
 *   4. Wait until the floor is InService and Cloud Map-healthy.
 */

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const portalAddressOverride = parseStringFlag(process.argv, 'portal');

  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  console.log(`--env ${env}: hydrating version '${version}' config from SSM + Secrets Manager...`);
  await hydrateProcessEnvFor(env, version);
  if (portalAddressOverride) {
    process.env.PORTAL_ADDRESS = portalAddressOverride;
    console.log(`Using portal address from --portal: ${portalAddressOverride}`);
  }

  const profile = profileFor(env);
  const state = VersionState.forEnv(env, version);
  const ctx = await setupContext({ l1: true, portal: true, l2Token: true });
  const { l1Client, portal } = ctx;
  console.log(`L1 sender (portal owner): ${l1Client.account.address}`);

  const fleet = await state.getFleet();
  if (!fleet) {
    throw new Error(`no fleet for '${version}' — run the enclave-fleet step first.`);
  }

  // ── Owner half: approve the locally-measured PCR0, then renounce ────────────
  const pcr0Hex = await state.getPcr0();
  if (!pcr0Hex) {
    throw new Error(`no pcr0 in SSM for '${version}' — run the enclave-fleet step first.`);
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
  const registrarAddress = await signingAddress(state, 'tee-registrar', () => state.registrarKey());
  const balance = await l1Client.getBalance({ address: registrarAddress as `0x${string}` });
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
  const names = fleetNames(env, version);
  const retired = await drainFleetToZero(clients, names.asg, 20 * 60, console.log);
  if (retired > 0) {
    console.log(`Retired ${retired} host(s); the fleet will come back on the current launch template.`);
  }

  const shared = await state.fleetShared();
  const min = profile.teeFleet.minCapacity;
  console.log(`Raising fleet ${names.asg} minimum to ${min}...`);
  await setFleetCapacity(clients, names.asg, min);

  await waitForInService(clients, names.asg, min, 45 * 60, console.log);

  const routable = await routableInstanceCount(clients.cloudMap, shared.namespaceName, names.cloudMapService);
  console.log(`Fleet up: ${routable} enclave(s) routable in Cloud Map.`);
  console.log(`Clients reach the fleet at ${await state.getEnclaveUrl()}.`);
}

/** The registrar's funding is external and pays every instance registration; the fleet and PCR0 come from
 *  enclave-fleet. The portal-owner state is not checked here: fleet-launch renounces it itself. */
export function preconditions(opts: StepOpts): Precondition[] {
  const state = VersionState.forEnv(opts.env, opts.version!);
  return [
    {
      name: 'fleet-and-pcr0-recorded',
      producedBy: 'enclave-fleet',
      check: async () => {
        const [fleet, pcr0] = await Promise.all([state.getFleet(), state.getPcr0()]);
        const missing = [fleet ? '' : 'fleet', pcr0 ? '' : 'pcr0'].filter(Boolean);
        return missing.length === 0 ? undefined : `missing ${missing.join(', ')} — run the enclave-fleet step.`;
      },
    },
    {
      name: 'registrar-funded',
      // The address is a bootstrap output; the balance itself remains an operator-supplied prerequisite.
      producedBy: 'bootstrap:protocol',
      check: async () => {
        const [rpcUrl, address] = await Promise.all([
          state.l1RpcUrl(),
          signingAddress(state, 'tee-registrar', () => state.registrarKey()),
        ]);
        return (await isUnfunded(rpcUrl, address))
          ? `registrar EOA ${address} is unfunded — it pays every instance registration.`
          : undefined;
      },
    },
  ];
}

runAsScript(import.meta.url, run);
