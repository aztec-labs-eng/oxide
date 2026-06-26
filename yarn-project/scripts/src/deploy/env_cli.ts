import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateKeyToAccount } from 'viem/accounts';

import { type DeployEnv, isAwsEnv, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { EnvState } from '../lib/env_state.js';
import { run as ensStep } from './steps/ens.js';
import { run as envL1Step } from './steps/env_l1.js';
import { run as envPublishStep } from './steps/env_publish.js';
import { run as resolverSignupStep } from './steps/resolver_signup.js';

/**
 * The ENV-level deploy orchestrator (the sibling of the per-version `cli.ts`). Owns the shared,
 * version-independent layer: the env L1 contracts, the ENS resolver wiring, the resolver-record
 * signup (placeholder pool), the off-chain service hosting, and the `shared` block publish.
 *
 *   deploy/deploy-env [--env dev] [--from <step>] [--to <step>] [--only <step>] [--force]
 *
 * Steps: 01-contracts, 02-ens, 03-resolver-signup, 04-services, 05-publish.
 *
 * Prerequisites (run with admin creds, NOT the deploy role): the bootstrap + `seed_env_keys` +
 * `seed-secrets.sh`. The resolver-service process is NOT started here — it boots at the first
 * version deploy, which supplies its publisher block.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DEPLOY_DIR = path.join(REPO_ROOT, 'deploy');

const ENV_STEPS = ['01-contracts', '02-ens', '03-resolver-signup', '04-services', '05-publish'] as const;
type EnvStep = (typeof ENV_STEPS)[number];

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

function runShellStep(script: string, env: NodeJS.ProcessEnv): void {
  const result = spawnSync('bash', [path.join(DEPLOY_DIR, script)], { stdio: 'inherit', env });
  if (result.status !== 0) {
    throw new Error(`${script} failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
}

/** Resolve every input the service-staging shell step needs (addresses + secrets) and run it. */
async function runServices(state: EnvState, force: boolean): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded — run 01-contracts first.');
  }
  const [
    accountUri,
    resolverUri,
    launchTemplateId,
    eipAllocationId,
    chainId,
    l1RpcUrl,
    depositToken,
    paymasterSignerKey,
    domainOwnerKey,
    bundlerKey,
    resolverCircuitKey,
  ] = await Promise.all([
    state.ecrAccountServiceUri(),
    state.ecrResolverServiceUri(),
    state.svcHostLaunchTemplateId(),
    state.svcHostEipAllocationId(),
    state.chainId(),
    state.l1RpcUrl(),
    state.token(),
    state.paymasterSignerKey(),
    state.domainOwnerKey(),
    state.bundlerKey(),
    state.resolverCircuitKey(),
  ]);

  runShellStep('env-services-stage.sh', {
    ...process.env,
    ENV_NAME: state.env,
    FORCE: force ? 'true' : 'false',
    ACCOUNT_SERVICE_URI: accountUri,
    RESOLVER_SERVICE_URI: resolverUri,
    LAUNCH_TEMPLATE_ID: launchTemplateId,
    EIP_ALLOCATION_ID: eipAllocationId,
    // account-service env (started at env time).
    OXIDE_ACCOUNT_CHAIN_ID: chainId,
    OXIDE_ACCOUNT_L1_RPC_URL: l1RpcUrl,
    OXIDE_ACCOUNT_PAYMASTER: contracts.paymaster,
    OXIDE_ACCOUNT_PAYMASTER_SIGNER_PRIVATE_KEY: paymasterSignerKey,
    OXIDE_ACCOUNT_REGISTRY: contracts.registry,
    OXIDE_ACCOUNT_DOMAIN_OWNER_PRIVATE_KEY: domainOwnerKey,
    OXIDE_ACCOUNT_FACTORY: contracts.accountFactory,
    OXIDE_ACCOUNT_BUNDLER_PRIVATE_KEY: bundlerKey,
    // resolver-service env (version-independent half only; staged disabled until a version starts it).
    OXIDE_RESOLVER_PRIVATE_KEY: resolverCircuitKey,
    OXIDE_RESOLVER_REGISTRY_ADDRESS: contracts.registry,
    OXIDE_RESOLVER_L1_RPC_URL: l1RpcUrl,
    OXIDE_RESOLVER_DEPOSIT_TOKENS: depositToken,
  });
}

async function runStep(step: EnvStep, env: DeployEnv, force: boolean, state: EnvState): Promise<void> {
  const opts = { env, force };
  switch (step) {
    case '01-contracts':
      await envL1Step(opts);
      break;
    case '02-ens':
      await ensStep(opts);
      break;
    case '03-resolver-signup':
      await resolverSignupStep(opts);
      break;
    case '04-services':
      await runServices(state, force);
      break;
    case '05-publish':
      await envPublishStep(opts);
      break;
  }
}

function selectSteps(args: readonly string[]): EnvStep[] {
  const only = parseStringFlag(args, 'only');
  const from = parseStringFlag(args, 'from');
  const to = parseStringFlag(args, 'to');
  const check = (s: string | undefined, flag: string): void => {
    if (s && !ENV_STEPS.includes(s as EnvStep)) {
      throw new Error(`unknown --${flag} step '${s}' (one of: ${ENV_STEPS.join(', ')}).`);
    }
  };
  check(only, 'only');
  check(from, 'from');
  check(to, 'to');
  if (only) {
    return [only as EnvStep];
  }
  const start = from ? ENV_STEPS.indexOf(from as EnvStep) : 0;
  const end = to ? ENV_STEPS.indexOf(to as EnvStep) : ENV_STEPS.length - 1;
  return ENV_STEPS.slice(start, end + 1);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const env = parseEnvFlag(argv);
  if (!isAwsEnv(env)) {
    throw new Error(`deploy-env requires an AWS env (dev/staging), got --env ${env}.`);
  }
  const force = argv.includes('--force');
  const steps = selectSteps(argv);
  const state = EnvState.forEnv(env);

  // Surface the deployer/record-owner/bundler addresses up front; they must be funded.
  const deployer = privateKeyToAccount((await state.deployerKey()) as `0x${string}`).address;
  log(`\noxide env deploy: env=${env} deployer=${deployer} steps=${steps.join(',')}`);

  for (const step of steps) {
    log(`\n════════ ${step} ════════`);
    await runStep(step, env, force, state);
  }

  log(`\nEnv deploy complete for '${env}'. Shared contracts: ${JSON.stringify(await state.getContracts())}`);
}

runAsScript(import.meta.url, main);
