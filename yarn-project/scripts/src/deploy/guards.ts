import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { parseEnvFlag } from '@oxide/deploy-lib/env.js';
import { environmentFor } from '@oxide/deploy-lib/environment_config.js';
import { type Env, ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { spawnSync } from 'node:child_process';
import { createPublicClient, http } from 'viem';

/**
 * Preflight guards for the orchestrator, run once before the step sequence rather than per step.
 * Mirror the bash `oxide::deploy::account_guard` / `require_tools` so a laptop run and a CI run share
 * the same checks.
 */

export async function withProtocolVersionState(
  args: readonly string[],
  opts: { version: string; banner: (env: Env) => string },
): Promise<ProtocolVersionState> {
  const env = parseEnvFlag(args);
  const state = ProtocolVersionState.forEnv(env, opts.version);
  process.stderr.write(`\n${opts.banner(env)}\n`);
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

export async function accountGuard(state: ProtocolVersionState, region = environmentFor(state.env).aws.region): Promise<string> {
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
      `account guard: credentials are for ${caller}, but ${state.env} shared handles target ${expected}.`,
    );
  }
  return caller;
}

export async function chainGuard(state: ProtocolVersionState, rpcUrl: string): Promise<string> {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const actual = String(await client.getChainId());
  const expected = await state.chainId();
  if (actual !== expected) {
    throw new Error(`chain-id guard: RPC reports ${actual}, but ${state.env} expects ${expected}. Wrong RPC.`);
  }
  return actual;
}
