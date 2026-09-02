import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { parseDeploymentEnvFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { type DeploymentEnv, VersionState } from '@oxide/deploy-lib/state.js';

import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { spawnSync } from 'node:child_process';
import { createPublicClient, http } from 'viem';

/**
 * Preflight guards for the orchestrator, run once before the step sequence rather than per step.
 */

/**
 * Shared subcommand preamble: resolve `--deployment-env`, print the banner, run {@link accountGuard}, and build the
 * version's {@link VersionState}. Command-specific `--plan` handling stays in the caller.
 */
export async function withVersionState(
  args: readonly string[],
  opts: { version: string; banner: (deploymentEnv: DeploymentEnv) => string },
): Promise<VersionState> {
  const deploymentEnv = parseDeploymentEnvFlag(args);
  process.stderr.write(`\n${opts.banner(deploymentEnv)}\n`);
  await accountGuard(deploymentEnv);
  return VersionState.forDeploymentEnv(deploymentEnv, opts.version);
}

/** Fail early and loudly if a required CLI tool is absent from PATH. */
export function requireTools(tools: readonly string[]): void {
  const missing = tools.filter(t => spawnSync('which', [t], { stdio: 'ignore' }).status !== 0);
  if (missing.length > 0) {
    throw new Error(`missing required tool(s) on PATH: ${missing.join(', ')}.`);
  }
}

/**
 * The account a deployment env lives in is committed in its profile (pinned to the bootstrap tfvars by test), so the
 * expectation never comes from state the caller's own account could hold.
 */
export function assertCallerAccount(deploymentEnv: DeploymentEnv, caller: string | undefined): string {
  const expected = profileFor(deploymentEnv).awsAccountId;
  if (!caller) {
    throw new Error('STS GetCallerIdentity returned no account id.');
  }
  if (caller !== expected) {
    throw new Error(
      `account guard: credentials are for ${caller}, but deployment env '${deploymentEnv}' is account ${expected}.`,
    );
  }
  return caller;
}

/** Confirm the ambient AWS credentials target the deployment env's account. Returns the caller's account id. */
export async function accountGuard(deploymentEnv: DeploymentEnv, region = 'us-east-1'): Promise<string> {
  const sts = new STSClient({ region, credentials: cliCredentialProvider() });
  let caller: string | undefined;
  try {
    caller = (await sts.send(new GetCallerIdentityCommand({}))).Account ?? undefined;
  } catch (err: unknown) {
    throw new Error(`no valid AWS credentials (set AWS_PROFILE / refresh your SSO session): ${(err as Error).message}`);
  }
  return assertCallerAccount(deploymentEnv, caller);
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
