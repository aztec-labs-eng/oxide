import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

/**
 * Supported `--env` values for the deploy scripts. `local` is the historical default — config comes
 * from `dotenv/config` and `scripts/.env`. `dev` pulls every input from AWS (SSM + Secrets Manager)
 * so the cd-dev workflow doesn't need to template a `.env` per run.
 *
 * `staging` / `prod` are intentionally left out of the switch statements — a future env should be
 * forced through a deliberate code review rather than silently inherit the dev path.
 */
export type DeployEnv = 'local' | 'dev';

const SUPPORTED_ENVS: readonly DeployEnv[] = ['local', 'dev'];

const DEV_REGION = 'us-east-1';
const DEV_DEPLOYER_KEY_SECRET = 'oxide/dev/bridge-deployer-key';
const DEV_SSM_PREFIX = '/oxide/dev';

/**
 * Read `--env <value>` from argv and validate it. Defaults to `local` when the flag is absent.
 * Throws on any unknown value — including `staging` / `prod` — to keep half-finished env modes
 * out of cd-dev by accident.
 */
export function parseEnvFlag(argv: readonly string[]): DeployEnv {
  const idx = argv.indexOf('--env');
  if (idx === -1) {
    return 'local';
  }
  const value = argv[idx + 1];
  if (!value) {
    throw new Error('--env requires a value (one of: ' + SUPPORTED_ENVS.join(', ') + ')');
  }
  if (!SUPPORTED_ENVS.includes(value as DeployEnv)) {
    throw new Error(
      `--env ${value} not supported. Supported: ${SUPPORTED_ENVS.join(', ')}. ` +
        'Staging/prod must be added behind their own code path.',
    );
  }
  return value as DeployEnv;
}

/**
 * Pop a `--<name> <value>` arg out of argv-style array and return it (or `undefined`).
 * Used for CLI args that aren't `--env` — keeps the parsing in one place.
 */
export function parseStringFlag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(`--${name}`);
  if (idx === -1) {
    return undefined;
  }
  const value = argv[idx + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`--${name} requires a value`);
  }
  return value;
}

/**
 * Per-env SSM parameter map. Centralised so deploy/register/ensure-l2-account all read the same
 * keys. The values come from the `dev_config` ssm-params module in terraform/envs/dev/main.tf;
 * the rollup-version pin in particular gets refreshed when Aztec testnet resets (see GK-599).
 */
export interface DevConfig {
  l1ChainId: string;
  l1RpcUrl: string;
  l2NodeUrl: string;
  l2RollupVersion: string;
  l2SponsoredFpcAddress: string;
}

const DEV_SSM_PARAMS = {
  l1ChainId: 'l1/chain-id',
  l1RpcUrl: 'l1/rpc-url',
  l2NodeUrl: 'l2/aztec-node-url',
  l2RollupVersion: 'l2/rollup-version',
  l2SponsoredFpcAddress: 'l2/sponsored-fpc-address',
} as const;

/**
 * Fetch the five dev SSM parameters in one shot. Sequential rather than parallel — five GetParameter
 * calls land in well under a second from us-east-1, and surfacing errors one at a time is easier to
 * diagnose than a batched failure.
 */
async function fetchDevConfig(ssm: SSMClient): Promise<DevConfig> {
  const out: Partial<DevConfig> = {};
  for (const [field, suffix] of Object.entries(DEV_SSM_PARAMS) as [keyof DevConfig, string][]) {
    const name = `${DEV_SSM_PREFIX}/${suffix}`;
    const res = await ssm.send(new GetParameterCommand({ Name: name }));
    const value = res.Parameter?.Value;
    if (!value) {
      throw new Error(`SSM parameter ${name} is empty or missing`);
    }
    out[field] = value;
  }
  return out as DevConfig;
}

async function fetchDevDeployerKey(secrets: SecretsManagerClient): Promise<string> {
  const res = await secrets.send(new GetSecretValueCommand({ SecretId: DEV_DEPLOYER_KEY_SECRET }));
  const value = res.SecretString;
  if (!value) {
    throw new Error(`Secret ${DEV_DEPLOYER_KEY_SECRET} has no SecretString (binary secrets are not supported here)`);
  }
  const trimmed = value.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error(
      `Secret ${DEV_DEPLOYER_KEY_SECRET} is not a 32-byte 0x-prefixed hex private key. ` +
        'Re-seed via `aws secretsmanager put-secret-value`.',
    );
  }
  return trimmed;
}

/**
 * Inject the dev config + deployer key into `process.env` so the existing `env.ts` getters
 * (`ethereumHost()`, `l1PrivateKey()`, `nodeUrl()`, `sponsoredFpcAddress()`) Just Work without
 * needing a parallel AWS-aware code path through `setupContext`.
 *
 * Returns the resolved `DevConfig` so callers (e.g. `deploy_bridge`'s rollup-version check) can
 * read the SSM-pinned values directly.
 */
export async function hydrateProcessEnvForDev(): Promise<DevConfig> {
  const ssm = new SSMClient({ region: DEV_REGION });
  const secrets = new SecretsManagerClient({ region: DEV_REGION });

  const [config, deployerKey] = await Promise.all([fetchDevConfig(ssm), fetchDevDeployerKey(secrets)]);

  // Set rather than overwrite if the caller already exported a value — useful for local testing
  // against staged AWS state without putting a real key on disk.
  setIfUnset('ETHEREUM_HOST', config.l1RpcUrl);
  setIfUnset('AZTEC_NODE_URL', config.l2NodeUrl);
  setIfUnset('SPONSORED_FPC_ADDRESS', config.l2SponsoredFpcAddress);
  setIfUnset('L1_PRIVATE_KEY', deployerKey);

  return config;
}

function setIfUnset(name: string, value: string): void {
  if (!process.env[name]) {
    process.env[name] = value;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// L2 operator account cache. cd-dev runs `ensure_l2_account` once per tag and
// pins the keypair to SSM; subsequent registers reuse it instead of minting a
// fresh account every release (which would leak aliases and drift the L2-side
// note-tag index).
//
// Two-parameter split: the address lives in a plain String (queryable by ops
// without decrypt permission) and the secret material lives in a sibling
// SecureString. Both are under `/oxide/dev/l2/` so the cd-dev IAM policy can
// continue to wildcard `/oxide/dev/*`.
// ──────────────────────────────────────────────────────────────────────────────

export const DEV_L2_OPERATOR_PARAM = `${DEV_SSM_PREFIX}/l2/operator-account`;
export const DEV_L2_OPERATOR_SECRET_PARAM = `${DEV_SSM_PREFIX}/l2/operator-account-secret`;

export interface CachedL2Operator {
  address: string;
  /** Hex-encoded Fr. */
  secret: string;
  /** Hex-encoded Fr. */
  salt: string;
}

export async function readDevL2OperatorAddress(): Promise<string | undefined> {
  const ssm = new SSMClient({ region: DEV_REGION });
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: DEV_L2_OPERATOR_PARAM }));
    return res.Parameter?.Value ?? undefined;
  } catch (err: unknown) {
    if (isParameterNotFound(err)) {
      return undefined;
    }
    throw err;
  }
}

export async function readDevL2OperatorSecret(): Promise<{ secret: string; salt: string } | undefined> {
  const ssm = new SSMClient({ region: DEV_REGION });
  try {
    const res = await ssm.send(
      new GetParameterCommand({ Name: DEV_L2_OPERATOR_SECRET_PARAM, WithDecryption: true }),
    );
    const value = res.Parameter?.Value;
    if (!value) {
      return undefined;
    }
    const parsed = JSON.parse(value) as { secret?: string; salt?: string };
    if (!parsed.secret || !parsed.salt) {
      throw new Error(`SSM ${DEV_L2_OPERATOR_SECRET_PARAM} JSON missing secret/salt fields`);
    }
    return { secret: parsed.secret, salt: parsed.salt };
  } catch (err: unknown) {
    if (isParameterNotFound(err)) {
      return undefined;
    }
    throw err;
  }
}

export async function writeDevL2OperatorAccount(operator: CachedL2Operator): Promise<void> {
  const ssm = new SSMClient({ region: DEV_REGION });
  // Address first (plain string). Overwrite=false makes a concurrent-init race fail loudly on the
  // second writer instead of silently blessing whichever runner got there last.
  await ssm.send(
    new PutParameterCommand({
      Name: DEV_L2_OPERATOR_PARAM,
      Value: operator.address,
      Type: 'String',
      Overwrite: false,
      Description: 'Cached L2 operator account address (set by ensure_l2_account on first cd-dev run).',
    }),
  );
  await ssm.send(
    new PutParameterCommand({
      Name: DEV_L2_OPERATOR_SECRET_PARAM,
      Value: JSON.stringify({ secret: operator.secret, salt: operator.salt }),
      Type: 'SecureString',
      Overwrite: false,
      Description: 'L2 operator account keypair (secret + salt JSON) used by cd-dev register-enclave.',
    }),
  );
}

function isParameterNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'ParameterNotFound';
}
