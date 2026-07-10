import { NO_FROM } from '@aztec/aztec.js/account';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { type AccountManager, ContractInitializationStatus } from '@aztec/aztec.js/wallet';

import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import * as accountStore from '../lib/account_store.js';
import {
  type DeployEnv,
  devL2OperatorParam,
  hydrateProcessEnvFor,
  isAwsEnv,
  parseEnvFlag,
  parseStringFlag,
  readDevL2OperatorAddress,
  readDevL2OperatorSecret,
  writeDevL2OperatorAccount,
} from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { profileFor } from '../lib/env_profile.js';
import { type ScriptContext, ensureAccountDeployed, setupContext } from '../lib/setup.js';
import { VersionState } from '../lib/state.js';
import type { StepOpts } from './cli_args.js';
import { ensureFeeJuice, feeJuiceBridgeAmount } from './fee_juice.js';

/**
 * Idempotent L2 operator account provisioning, scoped to one version.
 *
 * `register_enclave` calls `consume_signer_registration` on L2, which needs a funded L2 account. We
 * want exactly one such account per version — minting a fresh one each run would leak aliases into
 * the wallet, drift the L2-side note-tag index, and complicate reconciliation against the registry.
 *
 * The keypair lives in two version-scoped SSM parameters:
 *   - `/oxide/<env>/versions/<version>/l2-operator-account` (String): the AztecAddress.
 *   - `/oxide/<env>/versions/<version>/l2-operator-account-secret` (SecureString): JSON
 *     `{secret, salt}` for re-deriving the schnorr account on a fresh runner. KMS-encrypted.
 *
 * Flow:
 *   1. Read SSM. If both params are present, hydrate `.accounts/operator-<version>.json` and exit.
 *   2. If neither is present, generate a fresh keypair, deploy it (sponsored FPC, or bridged
 *      fee-juice claim-and-pay on fee-juice envs), write both back to
 *      SSM (Overwrite=false), and persist the local alias for the same run's register step.
 *   3. Partial state (one param set) is a hard error — surfaces a bad manual edit instead of
 *      silently re-creating a divergent account.
 *
 * The alias is `operator-<version>`, distinct from the `deployer` alias the L2 token deploy uses and
 * from other versions' operators, so no two roles or versions share key material.
 */

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  if (!isAwsEnv(env)) {
    throw new Error(`ensure_l2_account: requires an AWS env (dev/staging/prod), got --env ${env}.`);
  }
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const profile = profileFor(env);
  const alias = `operator-${version}`;
  const operatorParam = devL2OperatorParam(env, version);

  console.log(`--env ${env}: hydrating version '${version}' config from SSM...`);
  await hydrateProcessEnvFor(env, version);

  const [cachedAddress, cachedSecret] = await Promise.all([
    readDevL2OperatorAddress(env, version),
    readDevL2OperatorSecret(env, version),
  ]);

  if (cachedAddress && cachedSecret) {
    AztecAddress.fromStringUnsafe(cachedAddress);
    const secret = Fr.fromHexString(cachedSecret.secret);
    const salt = Fr.fromHexString(cachedSecret.salt);
    console.log(`L2 operator already cached at ${operatorParam}: ${cachedAddress}`);

    // Mirror to .accounts/ so the next step in the same deploy (register_enclave) can use the
    // existing `getOrCreateAccount` codepath without an AWS-aware fork.
    accountStore.save(alias, secret, salt, AztecAddress.fromStringUnsafe(cachedAddress));
    console.log(`Mirrored cached keypair to .accounts/${alias}.json`);

    // The keypair is pinned in SSM, but that does not mean the account is live on the rollup the node
    // currently serves. A clean-room run rebuilds the rollup while the SSM pin survives, leaving the
    // cached operator un-deployed on the fresh chain — `register_enclave`'s L2 tx would then fail
    // private execution with `Failed to get a note`. Deploy it now if it is not already initialized.
    const ctx = await setupContext({ feePayment: profile.feePayment, l1: profile.feePayment === 'fee-juice' });
    const account = await ctx.wallet.createSchnorrAccount(secret, salt, deriveSchnorrSigningKey(secret));
    if (profile.feePayment === 'fee-juice') {
      await deployAccountWithFeeJuice(env, version, ctx, alias, account);
    } else {
      await ensureAccountDeployed(alias, account, ctx.wallet, ctx.paymentMethod);
    }
    return;
  }

  if (cachedAddress || cachedSecret) {
    // Partial state — one param set, the other empty. A correctly-cached operator has both.
    throw new Error(
      `Partial SSM state: address=${Boolean(cachedAddress)} secret=${Boolean(cachedSecret)}. ` +
        'Manual cleanup required before ensure_l2_account can proceed (both SSM params must be empty to seed fresh).',
    );
  }

  console.log(`No cached L2 operator account at ${operatorParam}; creating a fresh one.`);

  if (accountStore.exists(alias)) {
    // Local stale state would shadow the freshly-deployed account and confuse the output.
    const local = accountStore.load(alias);
    throw new Error(
      `Local .accounts/${alias}.json already exists at ${local.address.toString()} but SSM ${operatorParam} is empty. ` +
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
    await deployAccountWithFeeJuice(env, version, ctx, alias, account);
  } else {
    console.log(`  deploying (sponsored, real proof, ~10s)...`);
    const deployMethod = await account.getDeployMethod();
    const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { paymentMethod: ctx.paymentMethod } });
    console.log(`  ${alias} deploy tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  }

  // SSM PutParameter with Overwrite=false: if a concurrent runner already pinned a different
  // operator, this throws ParameterAlreadyExists and we surface the race instead of overwriting.
  await writeDevL2OperatorAccount(env, version, {
    address: account.address.toString(),
    secret: secret.toString(),
    salt: salt.toString(),
  });
  console.log(`Pinned new L2 operator to SSM (${operatorParam} + -secret).`);

  accountStore.save(alias, secret, salt, account.address);
  console.log(`Persisted .accounts/${alias}.json`);
}

/**
 * Fee-juice sibling of {@link ensureAccountDeployed}: bridge juice to the account's public balance
 * and deploy it claim-and-pay. Idempotent on the account's initialization status; a resumed run
 * picks the bridge back up from the persisted pending claim.
 */
async function deployAccountWithFeeJuice(
  env: DeployEnv,
  version: string,
  ctx: ScriptContext,
  alias: string,
  account: AccountManager,
): Promise<void> {
  const { initializationStatus } = await ctx.wallet.getContractMetadata(account.address);
  if (initializationStatus === ContractInitializationStatus.INITIALIZED) {
    return;
  }
  const state = VersionState.forEnv(env, version);
  const claimMethod = await ensureFeeJuice(state, ctx.node, ctx.l1Client, account.address, {
    bridgeAmount: await feeJuiceBridgeAmount(state),
  });
  console.log(`  deploying ${alias} (fee juice${claimMethod ? ' claim-and-pay' : ''}, real proof, ~10s)...`);
  const deployMethod = await account.getDeployMethod();
  const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { paymentMethod: claimMethod } });
  console.log(`  ${alias} deploy tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  if (claimMethod) {
    await state.clearFeeJuicePendingClaim();
  }
}

runAsScript(import.meta.url, run);
