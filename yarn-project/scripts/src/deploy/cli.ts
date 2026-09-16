import { parseDeploymentEnvFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';

import { runAsScript } from '../lib/entrypoint.js';
import { adoptFleet } from './adopt_fleet.js';
import { type Step, parseDeployArgs, selectSteps } from './cli_args.js';
import { runVersionStep } from './dispatch.js';
import { FORGE } from './foundry.js';
import { accountGuard, requireTools } from './guards.js';
import { importDeploymentEnv } from './import_deployment_env.js';
import { rehearseCommand } from './rehearse.js';
import { seed } from './seed.js';
import { liveDeps } from './steps/deps.js';
import { teardown } from './teardown.js';

/**
 * The per-version deploy orchestrator. Owns the step sequence, the idempotency checks, and the
 * seed/teardown subcommands. The TS steps run in-process through the typed `VersionState`; the
 * genuinely-shell steps (build, forge broadcast, enclave/service host staging) are spawned from
 * `deploy/`. This script is invoked by the thin `deploy/deploy` entrypoint.
 *
 *   deploy/deploy --deployment-env <name> --version v4 [--from <step>] [--to <step>] [--only <step>] [--plan]
 *     [--force] [--yes]
 *   deploy/deploy --deployment-env <name> --version <label> --only 05-manifest [--plan]
 *     [--patch-endpoints] | [--remove <portal>]   (manifest maintenance modes)
 *   deploy/deploy seed --deployment-env <name> --version v4 --aztec-node-url <url> [--rollup-version N]
 *     [--fee-juice-amount <base-units>] [--relayer-key 0x…]
 *     [--claim-fpc-class-id 0x… --claim-fpc-password-hash 0x… --claim-fpc-salt 0x…] [--swap-escrow-factory 0x…]
 *     (no relayer key on deployment envs that run none; 01-l1 derives the FPC beneficiary from the ClaimFPC inputs;
 *     the SwapEscrowFactory comes from script/DeploySwapOnWithdraw.s.sol and 05-manifest publishes it)
 *   deploy/deploy import --deployment-env <name> --version v4 --from-deployment-env <name> [--from-profile <p>]
 *     [--plan] [--force]
 *   deploy/deploy teardown --deployment-env <name> --version v4 [--complete] [--yes]
 *   deploy/deploy rehearse --deployment-env <name> --version v4 --fixture deploy/rehearsal/<name>.json
 *     --store <file> (--fork-url <upstream rpc> | --rpc-url <running fork>) [--to 01-contracts | --only 01-l1]
 *     [-- <step flags>]   (runs 01-contracts and 01-l1 on a chain fork with the state in <file>; see rehearse.ts)
 *
 * Step sequence and relayer behavior follow the deployment env profile (lib/deployment_env_profile.ts).
 */

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

/** Tools the selected steps shell out to. Failing up front is friendlier than failing mid-deploy. */
function toolsFor(steps: readonly Step[]): string[] {
  const tools = new Set(['node']);
  const has = (s: Step): boolean => steps.includes(s);
  const shellsOut = has('build') || has('03-enclave-fleet') || has('06-relayer') || has('07-resolver-cutover');
  if (shellsOut) {
    tools.add('bash'); // build.sh / fleet-stage.sh / relayer-stage.sh / deployment-env-services-stage.sh are spawned via bash
  }
  if (shellsOut || has('01-l1') || has('05-manifest')) {
    tools.add('git');
  }
  if (has('01-l1')) {
    tools.add(FORGE); // explorer verification after the deploy
  }
  if (has('03-enclave-fleet') || has('06-relayer') || has('07-resolver-cutover')) {
    for (const t of ['aws', 'docker', 'jq']) {
      tools.add(t);
    }
  }
  if (has('03-enclave-fleet')) {
    tools.add('terraform'); // the per-version fleet root (infra/version)
  }
  if (has('07-resolver-cutover')) {
    tools.add('curl'); // resolver-gateway-stage.sh smoke-checks the gateway's /health
  }
  return [...tools];
}

async function deploy(args: readonly string[]): Promise<void> {
  const a = parseDeployArgs(args);
  const deploymentEnv = parseDeploymentEnvFlag(args);
  const deps = liveDeps(deploymentEnv, a.version);
  const state = deps.versionState!;
  const steps = selectSteps(a, profileFor(deploymentEnv));

  log(
    `\noxide per-version deploy: deploymentEnv=${deploymentEnv} version=${a.version} region=${region()} steps=${steps.join(',')}`,
  );

  requireTools(toolsFor(steps));
  // The account guard needs AWS; a build-only run doesn't.
  if (steps.some(s => s !== 'build')) {
    const account = await accountGuard(deploymentEnv);
    log(`account guard ok (${account}).`);
  }

  for (const step of steps) {
    log(`\n════════ ${step} ════════`);
    await runVersionStep(step, a, deploymentEnv, deps, args);
  }

  if (!a.plan && !a.only) {
    const [portal, l2Token, enclaveUrl, relayerAddress] = await Promise.all([
      state.getPortal(),
      state.getL2Token(),
      state.getEnclaveUrl(),
      state.getRelayerAddress(),
    ]);
    log(`\nDeploy complete for '${a.version}'.`);
    log(`  portal      : ${portal ?? '(unset)'}`);
    log(`  l2 token    : ${l2Token ?? '(unset)'}`);
    log(`  enclave url : ${enclaveUrl ?? '(unset)'}`);
    log(`  relayer eoa : ${relayerAddress ?? '(unset)'}`);
  }
}

function region(): string {
  return process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (command === 'seed') {
    await seed(argv.slice(1));
  } else if (command === 'import') {
    await importDeploymentEnv(argv.slice(1));
  } else if (command === 'teardown') {
    await teardown(argv.slice(1));
  } else if (command === 'adopt-fleet') {
    await adoptFleet(argv.slice(1));
  } else if (command === 'rehearse') {
    await rehearseCommand(argv.slice(1));
  } else {
    // Default: a deploy. All args are flags.
    await deploy(argv);
  }
}

runAsScript(import.meta.url, main);
