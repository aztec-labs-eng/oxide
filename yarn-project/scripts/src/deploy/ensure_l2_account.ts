import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { NO_FROM } from '@aztec/aztec.js/account';

import {
  DEV_L2_OPERATOR_PARAM,
  hydrateProcessEnvForDev,
  parseEnvFlag,
  readDevL2OperatorAddress,
  readDevL2OperatorSecret,
  writeDevL2OperatorAccount,
} from '../lib/aws_env.js';
import * as accountStore from '../lib/account_store.js';
import { setupContext } from '../lib/setup.js';

/**
 * Idempotent L2 operator account provisioning for cd-dev.
 *
 * `register_enclave` calls `consume_signer_registration` on L2, which needs a funded L2 account. We
 * want exactly one such account per dev environment — minting a fresh one on every tag would leak
 * aliases into the wallet, drift the L2-side note-tag index for that env, and complicate later
 * reconciliation against the env-registry tuple.
 *
 * The keypair lives in two SSM parameters:
 *   - `/oxide/dev/l2/operator-account` (String): the AztecAddress, queryable by ops.
 *   - `/oxide/dev/l2/operator-account-secret` (SecureString): JSON `{secret, salt}` for re-deriving
 *     the schnorr account on a fresh runner. KMS-encrypted; cd-dev's IAM policy gates decrypt.
 *
 * Flow:
 *   1. Read SSM. If both params are present, hydrate `.accounts/operator.json` from them and exit.
 *   2. If neither is present, generate a fresh keypair, deploy via SponsoredFPC, write both back to
 *      SSM (Overwrite=false) and persist `.accounts/operator.json` so the same job's
 *      `register_enclave` step can pick it up.
 *   3. Partial state (one of the two params set) is a hard error — surfaces a bad manual edit
 *      instead of silently re-creating a divergent account.
 *
 * The alias used is `operator` — kept distinct from the `deployer` alias `deploy_bridge` uses, so
 * the two roles don't share key material.
 */

const ALIAS = 'operator';

async function main() {
  const env = parseEnvFlag(process.argv);
  if (env !== 'dev') {
    throw new Error(`ensure_l2_account: only --env dev is wired today (got --env ${env}).`);
  }

  console.log('--env dev: hydrating L2 config from SSM...');
  await hydrateProcessEnvForDev();

  const [cachedAddress, cachedSecret] = await Promise.all([readDevL2OperatorAddress(), readDevL2OperatorSecret()]);

  if (cachedAddress && cachedSecret) {
    AztecAddress.fromString(cachedAddress);
    Fr.fromHexString(cachedSecret.secret);
    Fr.fromHexString(cachedSecret.salt);
    console.log(`L2 operator already cached at ${DEV_L2_OPERATOR_PARAM}: ${cachedAddress}`);

    // Mirror to .accounts/ so the next step in the same cd-dev job (register_enclave) can use the
    // existing `getOrCreateAccount` codepath without an AWS-aware fork.
    accountStore.save(
      ALIAS,
      Fr.fromHexString(cachedSecret.secret),
      Fr.fromHexString(cachedSecret.salt),
      AztecAddress.fromString(cachedAddress),
    );
    console.log(`Mirrored cached keypair to .accounts/${ALIAS}.json`);
    emit({ alias: ALIAS, address: cachedAddress, created: false });
    return;
  }

  if (cachedAddress || cachedSecret) {
    // Partial state — one param set, the other empty. A correctly-cached operator has both.
    throw new Error(
      `Partial SSM state: address=${Boolean(cachedAddress)} secret=${Boolean(cachedSecret)}. ` +
        'Manual cleanup required before ensure_l2_account can proceed (both SSM params must be empty to seed fresh).',
    );
  }

  console.log(`No cached L2 operator account at ${DEV_L2_OPERATOR_PARAM}; creating a fresh one.`);

  if (accountStore.exists(ALIAS)) {
    // Local stale state would shadow the freshly-deployed account and confuse the cd-dev output.
    const local = accountStore.load(ALIAS);
    throw new Error(
      `Local .accounts/${ALIAS}.json already exists at ${local.address.toString()} but SSM ${DEV_L2_OPERATOR_PARAM} is empty. ` +
        'Refusing to overwrite cd-dev state from a stale local account. Either delete the local file or seed SSM manually.',
    );
  }

  const ctx = await setupContext();

  // Mirror getOrCreateAccount but capture the secret/salt so we can persist them to SSM. We can't
  // just call `getOrCreateAccount` because it only persists to `.accounts/` — and we need the
  // material to write to SSM SecureString in this same flow.
  const secret = Fr.random();
  const salt = Fr.random();
  const account = await ctx.wallet.createSchnorrAccount(secret, salt);
  console.log(`Generated ${ALIAS} → ${account.address.toString()}, deploying (sponsored, real proof, ~10s)...`);
  const deployMethod = await account.getDeployMethod();
  const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { paymentMethod: ctx.paymentMethod } });
  console.log(`  ${ALIAS} deploy tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);

  // SSM PutParameter with Overwrite=false: if a concurrent runner already pinned a different
  // operator, this throws ParameterAlreadyExists and we surface the race instead of overwriting.
  await writeDevL2OperatorAccount({
    address: account.address.toString(),
    secret: secret.toString(),
    salt: salt.toString(),
  });
  console.log(`Pinned new L2 operator to SSM (${DEV_L2_OPERATOR_PARAM} + ${DEV_L2_OPERATOR_PARAM}-secret).`);

  accountStore.save(ALIAS, secret, salt, account.address);
  console.log(`Persisted .accounts/${ALIAS}.json`);

  emit({ alias: ALIAS, address: account.address.toString(), created: true });
}

interface EnsureOutput {
  alias: string;
  address: string;
  created: boolean;
}

function emit(out: EnsureOutput): void {
  console.log('');
  console.log(`::oxide-l2-account::${JSON.stringify(out)}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
