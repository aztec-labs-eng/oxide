import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { parseDeploymentEnvFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { isSecretNotFound } from '@oxide/deploy-lib/state.js';

import {
  CreateSecretCommand,
  DescribeSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../lib/entrypoint.js';

/**
 * ADMIN script (run with admin creds, like infra/scripts/seed-secrets.sh — NOT the deploy role,
 * which only reads secrets). Generates the deployment-env-level signing keys and writes them to Secrets Manager
 * under `oxide/<deployment-env>/*`. Idempotent: a slot that already holds a value is left untouched, so re-runs
 * never rotate a live key. Prints each derived EOA address so you can fund them and set the ENS name
 * owner. In self mode, also fund the generated bundler and Paymaster sponsor; Pimlico mode does not
 * use the generated paymaster signer or bundler key at runtime.
 *
 *   node dest/deploy/seed_deployment_env_keys.js --deployment-env dev
 *
 * `portal-deployer-key`, `l1-rpc-url`, and `etherscan-api-key` are seeded separately (the deployer
 * key is funded out-of-band; the RPC url + explorer key are human-provided via seed-secrets.sh).
 * The relayer's L1 key is version-scoped, not deployment-env-level — seeded per version via
 * `deploy/deploy seed --relayer-key`.
 *
 * Where `infra/keys` provisions a KMS key for the same role, this still seeds the raw slot — the
 * consumers here have not been converted, so the raw key is what signs — but it says so against the
 * address, because two addresses for one role is the kind of thing that is otherwise only noticed
 * after one of them has been funded. See {@link KMS_PROVISIONED_EQUIVALENT}.
 */

const REGION = 'us-east-1';

/** secp256k1 EOA keys: domain-owner (NameClaim signer), paymaster signer, resolver-record owner,
 * resolver circuit key, bundler. `generatePrivateKey` yields a valid secp256k1 scalar. */
const ECDSA_KEY_SLOTS = [
  'domain-owner-key',
  'paymaster-signer-key',
  'resolver-record-owner-key',
  'resolver-circuit-key',
  'bundler-key',
] as const;

/**
 * Slots whose role `infra/keys` may also provision as a KMS key. None of these consumers read the
 * KMS key yet, so the raw slot is still what signs and is still seeded — this map exists so the
 * duplicate identity is reported at seed time instead of discovered on chain. A slot moves out of
 * here by having its consumer converted and its prompt deleted, in that order.
 */
const KMS_PROVISIONED_EQUIVALENT: Partial<Record<(typeof ECDSA_KEY_SLOTS)[number], string>> = {
  'domain-owner-key': 'domain-owner',
  'resolver-record-owner-key': 'resolver-record-owner',
};

export async function run(): Promise<void> {
  const deploymentEnv = parseDeploymentEnvFlag(process.argv);
  const secrets = new SecretsManagerClient({ region: REGION, credentials: cliCredentialProvider() });

  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);

  for (const slot of ECDSA_KEY_SLOTS) {
    const key = generatePrivateKey();
    const wrote = await seedIfEmpty(secrets, `oxide/${deploymentEnv}/${slot}`, key);
    const addr = privateKeyToAccount(key).address;
    console.log(`${wrote ? 'seeded' : 'kept  '} oxide/${deploymentEnv}/${slot}  (address ${addr})`);

    // A KMS key for the same role means two addresses exist for one job. That is tolerable only
    // while the consumer still reads the raw one — say so here, where somebody is looking at the
    // addresses they are about to fund, rather than leaving it to be noticed on chain.
    const kmsKeyId = KMS_PROVISIONED_EQUIVALENT[slot];
    if (kmsKeyId) {
      const arn = await state.signingKeyArn(kmsKeyId);
      if (arn) {
        const kmsAddress = await state.signingKeyAddress(kmsKeyId);
        console.log(
          `       note: infra/keys also provisions '${kmsKeyId}' (${kmsAddress ?? 'address unpublished'}). ` +
            'Its consumer still reads the raw key above, so that is the one to fund. Retire this ' +
            'slot when the consumer is converted — not before.',
        );
      }
    }
  }

  console.log(
    '\nFund the deployer and resolver record-owner EOAs. Fund the bundler and Paymaster stake only for self mode.',
  );
}

/**
 * Write `value` only when the slot has no value yet; leave a populated slot untouched (never rotate).
 * The slot normally already exists (Terraform creates it empty), so `PutSecretValue` is the usual
 * path; `CreateSecret` only fires when the secret is genuinely absent. `GetSecretValue` can't tell
 * "absent" from "exists but value-less" (both throw ResourceNotFoundException), so `DescribeSecret` —
 * which succeeds on a value-less slot — decides which it is.
 */
async function seedIfEmpty(secrets: SecretsManagerClient, id: string, value: string): Promise<boolean> {
  if (!(await secretExists(secrets, id))) {
    await secrets.send(new CreateSecretCommand({ Name: id, SecretString: value }));
    return true;
  }
  if (await hasValue(secrets, id)) {
    return false;
  }
  await secrets.send(new PutSecretValueCommand({ SecretId: id, SecretString: value }));
  return true;
}

async function secretExists(secrets: SecretsManagerClient, id: string): Promise<boolean> {
  try {
    await secrets.send(new DescribeSecretCommand({ SecretId: id }));
    return true;
  } catch (err: unknown) {
    if (isSecretNotFound(err)) {
      return false;
    }
    throw err;
  }
}

async function hasValue(secrets: SecretsManagerClient, id: string): Promise<boolean> {
  try {
    const res = await secrets.send(new GetSecretValueCommand({ SecretId: id }));
    return Boolean(res.SecretString?.trim());
  } catch (err: unknown) {
    if (isSecretNotFound(err)) {
      return false; // slot exists but has no value yet
    }
    throw err;
  }
}

runAsScript(import.meta.url, run);
