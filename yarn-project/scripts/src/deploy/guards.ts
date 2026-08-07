import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { parseDeploymentEnvFlag } from '@oxide/deploy-lib/deployment_env.js';
import { type DeploymentEnv, VersionState } from '@oxide/deploy-lib/state.js';

import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { spawnSync } from 'node:child_process';
import { createPublicClient, http } from 'viem';

/**
 * Preflight guards for the orchestrator, run once before the step sequence rather than per step.
 * Mirror the bash `oxide::deploy::account_guard` / `require_tools` so a laptop run and a CI run share
 * the same checks.
 */

/**
 * Shared subcommand preamble: resolve `--deployment-env`, build the version's {@link VersionState}, print the
 * banner, and run {@link accountGuard}. Each subcommand (seed / teardown / import) passes its
 * already-parsed version and a banner builder (handed the resolved deployment env) and gets back the guarded
 * state. Command-specific `--plan` handling stays in the caller — each prints different intent.
 */
export async function withVersionState(
  args: readonly string[],
  opts: { version: string; banner: (deploymentEnv: DeploymentEnv) => string },
): Promise<VersionState> {
  const deploymentEnv = parseDeploymentEnvFlag(args);
  const state = VersionState.forDeploymentEnv(deploymentEnv, opts.version);
  process.stderr.write(`\n${opts.banner(deploymentEnv)}\n`);
  await accountGuard(state);
  return state;
}

/** Fail early and loudly if a required CLI tool is absent from PATH. */
export function requireTools(tools: readonly string[]): void {
  const missing = tools.filter(t => spawnSync('which', [t], { stdio: 'ignore' }).status !== 0);
  if (missing.length > 0) {
    throw new Error(`missing required tool(s) on PATH: ${missing.join(', ')}.`);
  }
}

/**
 * Confirm the ambient AWS credentials target the same account the deployment env's shared handles live in. The
 * `deploy-role-arn` handle embeds that account id, so a present handle also proves the bootstrap ran
 * for this deployment env. Returns the caller's account id.
 */
export async function accountGuard(state: VersionState, region = 'us-east-1'): Promise<string> {
  const sts = new STSClient({ region, credentials: cliCredentialProvider() });
  let caller: string | undefined;
  try {
    caller = (await sts.send(new GetCallerIdentityCommand({}))).Account ?? undefined;
  } catch (err: unknown) {
    throw new Error(`no valid AWS credentials (set AWS_PROFILE / refresh your SSO session): ${(err as Error).message}`);
  }
  if (!caller) {
    throw new Error('STS GetCallerIdentity returned no account id.');
  }
  const roleArn = await state.deployRoleArn();
  const expected = roleArn.split(':')[4];
  if (!expected) {
    throw new Error(`could not parse account id from ${roleArn}.`);
  }
  if (caller !== expected) {
    throw new Error(
      `account guard: credentials are for ${caller}, but ${state.deploymentEnv} shared handles target ${expected}.`,
    );
  }
  return caller;
}

/**
 * Confirm the L1 RPC the deploy will broadcast to is the chain the deployment env expects (its shared
 * `l1/chain-id`). Reads the chain id straight off the RPC. Returns it as a string.
 */
export async function chainGuard(state: VersionState, rpcUrl: string): Promise<string> {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const actual = String(await client.getChainId());
  const expected = await state.chainId();
  if (actual !== expected) {
    throw new Error(
      `chain-id guard: RPC reports ${actual}, but ${state.deploymentEnv} expects ${expected}. Wrong RPC.`,
    );
  }
  return actual;
}
