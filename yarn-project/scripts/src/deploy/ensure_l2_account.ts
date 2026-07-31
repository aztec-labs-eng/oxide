import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { type AccountManager, ContractInitializationStatus } from '@aztec/aztec.js/wallet';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import {
  type CachedL2Account,
  type DeployEnv,
  type L2AccountRole,
  devL2AccountParam,
  hydrateProcessEnvFor,
  isAwsEnv,
  parseEnvFlag,
  parseStringFlag,
  readDevL2AccountAddress,
  readDevL2AccountSecret,
  writeDevL2Account,
} from '@oxide/deploy-lib/aws_env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { type ScriptContext, ensureAccountDeployed, setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import { runAsScript } from '../lib/entrypoint.js';
import type { StepOpts } from './cli_args.js';
import { DEFAULT_FEE_JUICE_MIN_BALANCE, ensureFeeJuice, feeJuiceBridgeAmount } from './fee_juice.js';

/**
 * Idempotent L2 account provisioning, scoped to one version and one role: `operator` (the account
 * `register_enclave` sends `consume_signer_registration` from) or `resolver` (the account
 * resolver-service broadcasts SIPA notes from). We want exactly one account per version and role —
 * minting a fresh one each run would leak aliases into the wallet, drift the L2-side note-tag
 * index, and complicate reconciliation.
 *
 * The keypair lives in two version-scoped SSM parameters:
 *   - `/oxide/<env>/versions/<version>/l2-<role>-account` (String): the AztecAddress.
 *   - `/oxide/<env>/versions/<version>/l2-<role>-account-secret` (SecureString): JSON
 *     `{secret, salt}` for re-deriving the schnorr account on a fresh runner. KMS-encrypted.
 *
 * Flow:
 *   1. Read SSM. If both params are present, hydrate `.accounts/<role>-<version>.json` and
 *      ensure the account is live on the current rollup.
 *   2. If neither is present, generate a fresh keypair, deploy it (sponsored FPC, or bridged
 *      fee-juice claim-and-pay on fee-juice envs), write both back to
 *      SSM (Overwrite=false), and persist the local alias for the same run's next step.
 *   3. Partial state (one param set) is a hard error — surfaces a bad manual edit instead of
 *      silently re-creating a divergent account.
 *
 * The alias is `<role>-<version>`, distinct from the `deployer` alias the L2 token deploy uses and
 * from other versions' accounts, so no two roles or versions share key material.
 */

export async function run(opts?: StepOpts & { role?: L2AccountRole }): Promise<CachedL2Account> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  if (!isAwsEnv(env)) {
    throw new Error(`ensure_l2_account: requires an AWS env (dev/staging/prod), got --env ${env}.`);
  }
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const role = opts?.role ?? (parseStringFlag(process.argv, 'role') as L2AccountRole | undefined) ?? 'operator';
  if (role !== 'operator' && role !== 'resolver') {
    throw new Error(`--role must be 'operator' or 'resolver', got '${role as string}'.`);
  }
  const profile = profileFor(env);
  const alias = `${role}-${version}`;
  const accountParam = devL2AccountParam(env, version, role);

  console.log(`--env ${env}: hydrating version '${version}' config from SSM...`);
  await hydrateProcessEnvFor(env, version);

  const [cachedAddress, cachedSecret] = await Promise.all([
    readDevL2AccountAddress(env, version, role),
    readDevL2AccountSecret(env, version, role),
  ]);

  if (cachedAddress && cachedSecret) {
    AztecAddress.fromStringUnsafe(cachedAddress);
    const secret = Fr.fromHexString(cachedSecret.secret);
    const salt = Fr.fromHexString(cachedSecret.salt);
    console.log(`L2 ${role} already cached at ${accountParam}: ${cachedAddress}`);

    // Mirror to .accounts/ so the next step in the same deploy (register_enclave for the operator)
    // can use the existing `getOrCreateAccount` codepath without an AWS-aware fork.
    accountStore.save(alias, secret, salt, AztecAddress.fromStringUnsafe(cachedAddress));
    console.log(`Mirrored cached keypair to .accounts/${alias}.json`);

    // The keypair is pinned in SSM, but that does not mean the account is live on the rollup the node
    // currently serves. A clean-room run rebuilds the rollup while the SSM pin survives, leaving the
    // cached account un-deployed on the fresh chain — its first L2 tx would then fail private
    // execution with `Failed to get a note`. Deploy it now if it is not already initialized.
    const ctx = await setupContext({ feePayment: profile.feePayment, l1: profile.feePayment === 'fee-juice' });
    const account = await ctx.wallet.createSchnorrAccount(secret, salt, deriveSchnorrSigningKey(secret));
    if (profile.feePayment === 'fee-juice') {
      await deployAccountWithFeeJuice(env, version, role, ctx, alias, account);
    } else {
      await ensureAccountDeployed(alias, account, ctx.wallet, ctx.paymentMethod);
    }
    return { address: cachedAddress, secret: cachedSecret.secret, salt: cachedSecret.salt };
  }

  if (cachedAddress || cachedSecret) {
    // Partial state — one param set, the other empty. A correctly-cached account has both.
    throw new Error(
      `Partial SSM state: address=${Boolean(cachedAddress)} secret=${Boolean(cachedSecret)}. ` +
        'Manual cleanup required before ensure_l2_account can proceed (both SSM params must be empty to seed fresh).',
    );
  }

  console.log(`No cached L2 ${role} account at ${accountParam}; creating a fresh one.`);

  if (accountStore.exists(alias)) {
    // Local stale state would shadow the freshly-deployed account and confuse the output.
    const local = accountStore.load(alias);
    throw new Error(
      `Local .accounts/${alias}.json already exists at ${local.address.toString()} but SSM ${accountParam} is empty. ` +
        'Refusing to overwrite deploy state from a stale local account. Either delete the local file or seed SSM manually.',
    );
  }

  const ctx = await setupContext({ feePayment: profile.feePayment, l1: profile.feePayment === 'fee-juice' });

  // Mirror getOrCreateAccount but capture the secret/salt so we can persist them to SSM. We can't
  // just call `getOrCreateAccount` because it only persists to `.accounts/` — and we need the
  // material to write to SSM SecureString in this same flow.
  const secret = Fr.random();
  const salt = Fr.random();
  const account = await ctx.wallet.createSchnorrAccount(secret, salt, deriveSchnorrSigningKey(secret));
  console.log(`Generated ${alias} → ${account.address.toString()}`);
  if (profile.feePayment === 'fee-juice') {
    await deployAccountWithFeeJuice(env, version, role, ctx, alias, account);
  } else {
    console.log(`  deploying (sponsored, real proof, ~10s)...`);
    const deployMethod = await account.getDeployMethod();
    const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { paymentMethod: ctx.paymentMethod } });
    console.log(`  ${alias} deploy tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  }

  const cached: CachedL2Account = {
    address: account.address.toString(),
    secret: secret.toString(),
    salt: salt.toString(),
  };
  // SSM PutParameter with Overwrite=false: if a concurrent runner already pinned a different
  // account, this throws ParameterAlreadyExists and we surface the race instead of overwriting.
  await writeDevL2Account(env, version, role, cached);
  console.log(`Pinned new L2 ${role} to SSM (${accountParam} + -secret).`);

  accountStore.save(alias, secret, salt, account.address);
  console.log(`Persisted .accounts/${alias}.json`);
  return cached;
}

/**
 * Fee-juice sibling of {@link ensureAccountDeployed}: bridge juice to the account's public balance
 * and deploy it claim-and-pay. Idempotent on the account's initialization status; a resumed run
 * picks the bridge back up from the persisted pending claim.
 */
async function deployAccountWithFeeJuice(
  env: DeployEnv,
  version: string,
  role: L2AccountRole,
  ctx: ScriptContext,
  alias: string,
  account: AccountManager,
): Promise<void> {
  const { initializationStatus } = await ctx.wallet.getContractMetadata(account.address);
  if (initializationStatus === ContractInitializationStatus.INITIALIZED) {
    const balance = await getFeeJuiceBalance(account.address, ctx.node);
    console.log(`  ${alias} already deployed (fee-juice balance ${balance}).`);
    if (balance < DEFAULT_FEE_JUICE_MIN_BALANCE) {
      // Topping up needs an L2 tx from the account to consume the claim, which this flow has none
      // of once the account is deployed.
      console.log(`  WARNING: balance is below ${DEFAULT_FEE_JUICE_MIN_BALANCE}; bridge a top-up by hand.`);
    }
    return;
  }
  const state = VersionState.forEnv(env, version);
  const claimMethod = await ensureFeeJuice(state, ctx.node, ctx.l1Client, account.address, role, {
    bridgeAmount: await feeJuiceBridgeAmount(state),
  });
  console.log(`  deploying ${alias} (fee juice${claimMethod ? ' claim-and-pay' : ''}, real proof, ~10s)...`);
  const deployMethod = await account.getDeployMethod();
  const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { paymentMethod: claimMethod } });
  console.log(`  ${alias} deploy tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  if (claimMethod) {
    await state.clearFeeJuicePendingClaim(role);
  }
}

runAsScript(import.meta.url, run);
