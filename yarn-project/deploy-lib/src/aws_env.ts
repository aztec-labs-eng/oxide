import { profileFor } from './env_profile.js';
import {
  type CachedL2Account,
  type DeployEnv,
  type L2AccountRole,
  type VersionDeployment,
  VersionState,
} from './state.js';

/**
 * CLI-flag parsing plus the `process.env` hydration that lets the `env.ts` getters resolve a
 * version's config without threading addresses on argv. The SSM/Secrets state itself lives in
 * {@link VersionState} (state.ts) — this module is the thin shim that pours one version's state into
 * `process.env` for the steps that read their config that way.
 *
 * `local` is the default (config from `dotenv/config` + `scripts/.env`); `dev`, `staging`, and
 * `prod` pull every input from AWS under their own `/oxide/<env>/…` scope. Behavior differences
 * between the envs live in the {@link profileFor} capability table, not in env literals here.
 */

export type { CachedL2Account, DeployEnv, L2AccountRole, VersionDeployment };

const SUPPORTED_ENVS: readonly DeployEnv[] = ['local', 'dev', 'staging', 'prod'];

/** Validate a bare env value against the supported whitelist. Throws on any unknown value. */
export function requireDeployEnv(value: string): DeployEnv {
  if (!SUPPORTED_ENVS.includes(value as DeployEnv)) {
    throw new Error(`env '${value}' not supported. Supported: ${SUPPORTED_ENVS.join(', ')}.`);
  }
  return value as DeployEnv;
}

/**
 * True for every AWS-backed env (`dev`, `staging`, `prod`) — anything that pulls its config from
 * `/oxide/<env>/…` SSM + Secrets rather than from local dotenv; `local` is the only env it returns
 * false for. Use this for the "is this an AWS deploy?" branch instead of enumerating env literals so
 * a newly added AWS env is never accidentally omitted. Returns a plain boolean, not
 * a type guard, so the defensive `else if (env !== 'local')` arms downstream still type-check.
 */
export function isAwsEnv(env: DeployEnv): boolean {
  return env !== 'local';
}

/**
 * Read `--env <value>` from argv and validate it. Defaults to `local` when the flag is absent.
 * Throws on any unknown value — including `prod`.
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
  return requireDeployEnv(value);
}

/**
 * Pop a `--<name> <value>` arg out of an argv-style array and return it (or `undefined`).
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
 * Per-env config resolved for the hydrate. `l1RpcUrl` comes from Secrets Manager (it embeds an API
 * key); the rest come from version-scoped SSM. The rollup-version pin gets refreshed when Aztec
 * testnet resets (an empty string means "track live"). `l2SponsoredFpcAddress` is empty on
 * fee-juice envs, which seed no sponsored FPC.
 */
export interface DevConfig {
  l1ChainId: string;
  l1RpcUrl: string;
  l2NodeUrl: string;
  l2RollupVersion: string;
  l2SponsoredFpcAddress: string;
}

/**
 * Inject a version's config into `process.env` so the `env.ts` getters (`ethereumHost()`,
 * `l1PrivateKey()`, `nodeUrl()`, `sponsoredFpcAddress()`, `portalAddress()`, …) resolve without
 * threading addresses on argv. Inputs come from `/oxide/<env>/versions/<version>/*` plus the shared
 * `/oxide/<env>/l1/*` handles, and that version's outputs (portal, l2-token, enclave-url) are
 * exported too. The deployer key is fetched only when the caller has not already pinned
 * `L1_PRIVATE_KEY` — a caller with its own signer (the registrar) must not pull a higher-authority
 * key into memory just to discard it.
 *
 * Returns the resolved {@link DevConfig} so callers (e.g. the rollup-version drift guard) can read
 * the SSM-pinned values directly.
 */
export async function hydrateProcessEnvFor(env: DeployEnv, version: string): Promise<DevConfig> {
  const st = VersionState.forEnv(env, version);
  const profile = profileFor(env);

  const [l2NodeUrl, l2SponsoredFpcAddress, l1ChainId, l2RollupVersion, l1RpcUrl, deployerKey] = await Promise.all([
    st.aztecNodeUrl(),
    // Fee-juice envs seed no sponsored FPC; reading it would throw on the missing parameter.
    profile.feePayment === 'sponsored' ? st.sponsoredFpc() : Promise.resolve(''),
    st.chainId(),
    st.rollupVersionPin(),
    st.l1RpcUrl(),
    process.env.L1_PRIVATE_KEY ? Promise.resolve(undefined) : st.deployerKey(),
  ]);
  const config: DevConfig = { l1ChainId, l1RpcUrl, l2NodeUrl, l2RollupVersion, l2SponsoredFpcAddress };

  // Set rather than overwrite if the caller already exported a value — useful for local testing
  // against staged AWS state without putting a real key on disk.
  setIfUnset('ETHEREUM_HOST', config.l1RpcUrl);
  setIfUnset('AZTEC_NODE_URL', config.l2NodeUrl);
  if (config.l2SponsoredFpcAddress) {
    setIfUnset('SPONSORED_FPC_ADDRESS', config.l2SponsoredFpcAddress);
  }
  if (deployerKey) {
    setIfUnset('L1_PRIVATE_KEY', deployerKey);
  }
  setIfUnset('L1_CHAIN_ID', config.l1ChainId);

  // Export this version's outputs. Each is optional: an early step (e.g. the L2 deploy, before the
  // enclave exists) sets only what's already on chain.
  const [portal, l2Token, enclaveUrl, token, nitroValidator] = await Promise.all([
    st.getPortal(),
    st.getL2Token(),
    st.getEnclaveUrl(),
    st.token().catch(() => undefined),
    st.optionalL1('nitro-validator'),
  ]);
  if (portal) {
    setIfUnset('PORTAL_ADDRESS', portal);
  }
  if (l2Token) {
    setIfUnset('L2_TOKEN_ADDRESS', l2Token);
  }
  if (enclaveUrl) {
    setIfUnset('TEE_ENCLAVE_HTTP_URL', enclaveUrl);
  }
  if (token) {
    setIfUnset('TOKEN_ADDRESS', token);
  }
  if (nitroValidator) {
    setIfUnset('NITRO_VALIDATOR_ADDRESS', nitroValidator);
  }

  return config;
}

function setIfUnset(name: string, value: string): void {
  if (!process.env[name]) {
    process.env[name] = value;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Thin function wrappers over VersionState, matching the call shapes the deploy steps use.
// ──────────────────────────────────────────────────────────────────────────────

export function devL2AccountParam(env: DeployEnv, version: string, role: L2AccountRole): string {
  return VersionState.forEnv(env, version).l2AccountParam(role);
}
export function devL2AccountSecretParam(env: DeployEnv, version: string, role: L2AccountRole): string {
  return VersionState.forEnv(env, version).l2AccountSecretParam(role);
}

export function readDevL2AccountAddress(
  env: DeployEnv,
  version: string,
  role: L2AccountRole,
): Promise<string | undefined> {
  return VersionState.forEnv(env, version).getL2AccountAddress(role);
}

export function readDevL2AccountSecret(
  env: DeployEnv,
  version: string,
  role: L2AccountRole,
): Promise<{ secret: string; salt: string } | undefined> {
  return VersionState.forEnv(env, version).getL2AccountSecret(role);
}

export function writeDevL2Account(
  env: DeployEnv,
  version: string,
  role: L2AccountRole,
  account: CachedL2Account,
): Promise<void> {
  return VersionState.forEnv(env, version).writeL2Account(role, account);
}

export function readVersionDeployment(env: DeployEnv, version: string): Promise<VersionDeployment> {
  return VersionState.forEnv(env, version).readDeployment();
}
