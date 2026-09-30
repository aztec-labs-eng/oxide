import { Fr } from '@aztec/aztec.js/fields';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import {
  hydrateProcessEnvFor,
  parseDeploymentEnvFlag,
  parseStringFlag,
  readDevL2AccountSecret,
} from '@oxide/deploy-lib/deployment_env.js';
import type { L2AccountRole } from '@oxide/deploy-lib/deployment_env.js';
import {
  ALIAS_FEE_JUICE_BRIDGE_AMOUNT,
  type ClaimStore,
  ensureAccountFunded,
  feeJuiceBridgeAmount,
} from '@oxide/deploy-lib/fee_juice.js';
import { loadAliasAccount, setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import { runAsScript } from '../lib/entrypoint.js';

/**
 * Top an L2 account back up with fee juice bridged from L1. Every L2 tx oxide sends is paid by its
 * sender, so an account that runs dry stops working — this is the tool the `FeeJuiceLow` alarm points
 * at. The deploy never does this on its own: re-funding a live account spends real L1 funds, so it
 * stays a deliberate act.
 *
 * Two shapes, matching the two places account keys live:
 *
 *   ops:fund-l2-account --alias alice
 *       a local `.accounts/` alias (a passkey test account). Reads AZTEC_NODE_URL / L1_PRIVATE_KEY from
 *       scripts/.env.
 *
 *   ops:fund-l2-account --deployment-env dev --version v5 --role resolver
 *       a version's SSM-pinned `operator` or `resolver` Schnorr account, with its config hydrated from SSM.
 *
 * Each run bridges the bridge amount at any balance, so each run spends L1 funds. If a run stops after
 * it persists the claim and before the L2 claim, the next run resumes that claim without a new bridge.
 */
export async function run(): Promise<void> {
  const alias = parseStringFlag(process.argv, 'alias');
  const version = parseStringFlag(process.argv, 'version');
  if ((alias && version) || (!alias && !version)) {
    throw new Error('Pass exactly one of --alias <alias> or --version <v> [--role operator|resolver].');
  }

  const ctx = alias ? await forAlias(alias) : await forRole(version!);
  const account = alias
    ? await loadAliasAccount(alias, ctx.wallet)
    : await ctx.wallet.createSchnorrAccount(ctx.secret, ctx.salt, deriveSchnorrSigningKey(ctx.secret));
  console.log(`Funding ${ctx.label} → ${account.address.toString()}`);
  await ensureAccountFunded(ctx.label, account, ctx, ctx.claims, { bridgeAmount: ctx.bridgeAmount, topUp: true });
}

type Target = Awaited<ReturnType<typeof setupContext>> & {
  label: string;
  secret: Fr;
  salt: Fr;
  claims: ClaimStore;
  bridgeAmount: bigint;
};

async function forAlias(alias: string): Promise<Target> {
  const stored = accountStore.load(alias);
  const ctx = await setupContext({ l1: true });
  return {
    ...ctx,
    label: alias,
    secret: stored.secret,
    salt: stored.salt,
    claims: accountStore.claimStore(alias),
    bridgeAmount: ALIAS_FEE_JUICE_BRIDGE_AMOUNT,
  };
}

async function forRole(version: string): Promise<Target> {
  const deploymentEnv = parseDeploymentEnvFlag(process.argv);
  const role = (parseStringFlag(process.argv, 'role') as L2AccountRole | undefined) ?? 'operator';
  if (role !== 'operator' && role !== 'resolver') {
    throw new Error(`--role must be 'operator' or 'resolver', got '${role as string}'.`);
  }
  console.log(`--deployment-env ${deploymentEnv}: hydrating version '${version}' config from SSM...`);
  await hydrateProcessEnvFor(deploymentEnv, version);

  const secretPair = await readDevL2AccountSecret(deploymentEnv, version, role);
  if (!secretPair) {
    throw new Error(`SSM has no L2 ${role} account for '${version}'. Create it with deploy/deploy seed-label.`);
  }
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);
  const ctx = await setupContext({ l1: true });
  return {
    ...ctx,
    label: `${role}-${version}`,
    secret: Fr.fromHexString(secretPair.secret),
    salt: Fr.fromHexString(secretPair.salt),
    claims: state.claimStore(role),
    bridgeAmount: await feeJuiceBridgeAmount(state),
  };
}

runAsScript(import.meta.url, run);
