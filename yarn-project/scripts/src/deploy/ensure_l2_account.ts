import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import { hydrateProcessEnvFor, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { ensureAccountFunded, feeJuiceBridgeAmount } from '@oxide/deploy-lib/fee_juice.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import type { CachedL2Account, L2AccountRole, L2AccountStore, VersionL2AccountRole } from '@oxide/deploy-lib/state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import { runAsScript } from '../lib/entrypoint.js';
import type { StepOpts } from './cli_args.js';

/**
 * Idempotent L2 account provisioning, scoped to one version and one role: `operator` (the account
 * the registrar Lambda sends `consume_signer_registration` from) or `resolver` (the account
 * resolver-service broadcasts SIPA notes from). Exactly one account per version and role —
 * minting a fresh one each run would drift the L2-side note-tag index and complicate reconciliation.
 *
 * The keypair lives in two version-scoped SSM parameters, the only place consumers read it from:
 *   - `/oxide/<env>/versions/<version>/l2-<role>-account` (String): the AztecAddress.
 *   - `/oxide/<env>/versions/<version>/l2-<role>-account-secret` (SecureString): JSON
 *     `{secret, salt}` for re-deriving the schnorr account on a fresh runner. KMS-encrypted.
 *
 * A cached keypair is re-deployed when the live rollup doesn't have it initialized (a testnet reset
 * outlives the SSM pin); a missing one is generated, deployed with a bridged fee-juice claim, and
 * pinned with Overwrite=false so a concurrent runner surfaces the race. Partial SSM state (one param
 * set) is a hard error — a bad manual edit, not a fresh version. A pinned address that no longer
 * matches the secret's derivation (account-artifact drift) is re-pinned to the derived address.
 */

export async function run(opts?: StepOpts & { role?: VersionL2AccountRole }): Promise<CachedL2Account> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const role = opts?.role ?? (parseStringFlag(process.argv, 'role') as VersionL2AccountRole | undefined) ?? 'operator';
  if (role !== 'operator' && role !== 'resolver') {
    throw new Error(`--role must be 'operator' or 'resolver', got '${role as string}'.`);
  }
  console.log(`--env ${env}: hydrating version '${version}' config from SSM...`);
  await hydrateProcessEnvFor(env, version);

  return ensureL2AccountIn(VersionState.forEnv(env, version), role, `${role}-${version}`);
}

/**
 * The scope-agnostic core: everything above only resolves which store and alias to drive. A version passes its
 * `VersionState`, the resolver its `ResolverState` — the provisioning, the drift re-pin and the fee-juice
 * bridge are identical, and duplicating them would be two copies of a path that moves real funds.
 */
export async function ensureL2AccountIn<R extends L2AccountRole>(
  store: L2AccountStore<R>,
  role: R,
  alias: string,
): Promise<CachedL2Account> {
  const accountParam = store.l2AccountParam(role);
  const [cachedAddress, cachedSecret] = await Promise.all([
    store.getL2AccountAddress(role),
    store.getL2AccountSecret(role),
  ]);

  if (cachedAddress && cachedSecret) {
    const pinned = AztecAddress.fromStringUnsafe(cachedAddress);
    const secret = Fr.fromHexString(cachedSecret.secret);
    const salt = Fr.fromHexString(cachedSecret.salt);
    console.log(`L2 ${role} already cached at ${accountParam}: ${cachedAddress}`);

    // The keypair is pinned in SSM, but that does not mean the account is live on the rollup the node
    // currently serves. A testnet reset rebuilds the rollup while the SSM pin survives, leaving the
    // cached account un-deployed on the fresh chain — its first L2 tx would then fail private
    // execution with `Failed to get a note`. Deploy it now if it is not already initialized.
    const ctx = await setupContext({ l1: true });
    const account = await ctx.wallet.createSchnorrAccount(secret, salt, deriveSchnorrSigningKey(secret));

    // The address derives from the account artifact, so an aztec bump moves it under a pinned secret.
    // Consumers (resolver record, balance gauge) read the pin — follow the derivation.
    if (!account.address.equals(pinned)) {
      console.log(`Pinned address is stale (artifact drift); re-pinning ${accountParam} → ${account.address}`);
      await store.repinL2AccountAddress(role, account.address.toString());
    }

    await ensureAccountFunded(alias, account, ctx, store.claimStore(role), {
      bridgeAmount: await feeJuiceBridgeAmount(store),
    });
    return { address: account.address.toString(), secret: cachedSecret.secret, salt: cachedSecret.salt };
  }

  if (cachedAddress || cachedSecret) {
    // Partial state — one param set, the other empty. A correctly-cached account has both.
    throw new Error(
      `Partial SSM state: address=${Boolean(cachedAddress)} secret=${Boolean(cachedSecret)}. ` +
        'Manual cleanup required before ensure_l2_account can proceed (both SSM params must be empty to seed fresh).',
    );
  }

  console.log(`No cached L2 ${role} account at ${accountParam}; creating a fresh one.`);

  const ctx = await setupContext({ l1: true });

  const secret = Fr.random();
  const salt = Fr.random();
  const account = await ctx.wallet.createSchnorrAccount(secret, salt, deriveSchnorrSigningKey(secret));
  console.log(`Generated ${alias} → ${account.address.toString()}`);

  const cached: CachedL2Account = {
    address: account.address.toString(),
    secret: secret.toString(),
    salt: salt.toString(),
  };
  // Pin before bridging: the bridge persists a claim secret scoped to this address, and that secret
  // is the only spend path for the funds it moves. SSM PutParameter with Overwrite=false means a
  // concurrent runner that already pinned a different account surfaces the race here, before any
  // L1 funds move, instead of after.
  await store.writeL2Account(role, cached);
  console.log(`Pinned new L2 ${role} to SSM (${accountParam} + -secret).`);

  await ensureAccountFunded(alias, account, ctx, store.claimStore(role), {
    bridgeAmount: await feeJuiceBridgeAmount(store),
  });
  return cached;
}

runAsScript(import.meta.url, run);
