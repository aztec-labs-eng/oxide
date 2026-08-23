import { Fr } from '@aztec/aztec.js/fields';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { hydrateProcessEnvFor, parseEnvFlag, parseStringFlag, readDevL2AccountSecret } from '@oxide/deploy-lib/env.js';
import type { VersionL2AccountRole } from '@oxide/deploy-lib/env.js';
import {
  ALIAS_FEE_JUICE_BRIDGE_AMOUNT,
  type ClaimStore,
  ensureAccountFunded,
  feeJuiceBridgeAmount,
} from '@oxide/deploy-lib/fee_juice.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import { runAsScript } from '../lib/entrypoint.js';

export async function run(): Promise<void> {
  const alias = parseStringFlag(process.argv, 'alias');
  const version = parseStringFlag(process.argv, 'version');
  if ((alias && version) || (!alias && !version)) {
    throw new Error('Pass exactly one of --alias <alias> or --version <v> [--role operator|resolver].');
  }

  const ctx = alias ? await forAlias(alias) : await forRole(version!);
  const account = await ctx.wallet.createSchnorrAccount(ctx.secret, ctx.salt, deriveSchnorrSigningKey(ctx.secret));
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
  const env = parseEnvFlag(process.argv);
  const role = (parseStringFlag(process.argv, 'role') as VersionL2AccountRole | undefined) ?? 'operator';
  if (role !== 'operator' && role !== 'resolver') {
    throw new Error(`--role must be 'operator' or 'resolver', got '${role as string}'.`);
  }
  console.log(`--env ${env}: hydrating version '${version}' config from SSM...`);
  await hydrateProcessEnvFor(env, version);

  const secretPair = await readDevL2AccountSecret(env, version, role);
  if (!secretPair) {
    throw new Error(`SSM has no L2 ${role} account for '${version}'. Run deploy:ensure-l2-account first.`);
  }
  const state = ProtocolVersionState.forEnv(env, version);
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
