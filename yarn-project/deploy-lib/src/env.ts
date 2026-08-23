import {
  type CachedL2Account,
  type Env,
  type VersionDeployment,
  type VersionL2AccountRole,
  VersionState,
} from './state.js';

/**
 * The env axis — `dev` / `staging` / `prod`, one AWS account each — plus the `process.env` hydration that lets
 * the `config.ts` getters resolve a version's config without threading addresses on argv. The SSM/Secrets state
 * itself lives in {@link VersionState} (state.ts); this module is the thin shim that pours one version's state
 * into `process.env` for the steps that read their config that way.
 *
 * Every env pulls its inputs from AWS under its own `/oxide/<env>/…` scope. Behavior differences between the
 * envs live in the `env_profile.ts` capability table, not in env literals here.
 */

export type { CachedL2Account, Env, VersionDeployment, VersionL2AccountRole };

const SUPPORTED_ENVS: readonly Env[] = ['dev', 'staging', 'prod'];

/** Validate a bare env value against the supported whitelist. Throws on any unknown value. */
export function requireEnv(value: string): Env {
  if (!SUPPORTED_ENVS.includes(value as Env)) {
    throw new Error(`env '${value}' not supported. Supported: ${SUPPORTED_ENVS.join(', ')}.`);
  }
  return value as Env;
}

/**
 * Read `--env <value>` from argv and validate it. Throws when the flag is absent or the value is unknown —
 * an env is never inferred.
 */
export function parseEnvFlag(argv: readonly string[]): Env {
  const idx = argv.indexOf('--env');
  if (idx === -1) {
    throw new Error('--env is required (one of: ' + SUPPORTED_ENVS.join(', ') + ')');
  }
  const value = argv[idx + 1];
  if (!value) {
    throw new Error('--env requires a value (one of: ' + SUPPORTED_ENVS.join(', ') + ')');
  }
  return requireEnv(value);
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
 * testnet resets (an empty string means "track live").
 */
export interface DevConfig {
  l1ChainId: string;
  l1RpcUrl: string;
  l2NodeUrl: string;
  l2RollupVersion: string;
}

/**
 * Inject a version's config into `process.env` so the `config.ts` getters (`ethereumHost()`,
 * `l1PrivateKey()`, `nodeUrl()`, `portalAddress()`, …) resolve without
 * threading addresses on argv. Inputs come from `/oxide/<env>/versions/<version>/*` plus the shared
 * `/oxide/<env>/l1/*` handles, and that version's outputs (portal, l2-token, enclave-url) are
 * exported too. The deployer key is fetched only when the caller has not already pinned
 * `L1_PRIVATE_KEY` — a caller with its own signer (the registrar) must not pull a higher-authority
 * key into memory just to discard it.
 *
 * Returns the resolved {@link DevConfig} so callers (e.g. the rollup-version drift guard) can read
 * the SSM-pinned values directly.
 */
/**
 * The env-scoped half of {@link hydrateProcessEnvFor}, for the resolver's nodes: they have no version, so they
 * cannot read a version's node URL or outputs. Sets only what an L1 tx and an Aztec client need.
 */
export async function hydrateProcessEnvForResolver(state: {
  chainId(): Promise<string>;
  l1RpcUrl(): Promise<string>;
  aztecNodeUrl(): Promise<string>;
  deployerKey(): Promise<string>;
  signingKeyArn(id: string): Promise<string | undefined>;
  signingKeyAddress(id: string): Promise<string | undefined>;
}): Promise<void> {
  const signerPinned = Boolean(process.env.L1_PRIVATE_KEY || process.env.OXIDE_L1_KMS_KEY_ID);
  const [kmsKeyId, kmsAddress] = await Promise.all([
    // ResolverState already scopes these reads under /resolver/keys. The manifest id is `deployer`;
    // adding `resolver-` here looks for a handle no key root publishes and incorrectly falls back to
    // the protocol's raw portal-deployer secret.
    state.signingKeyArn('deployer'),
    state.signingKeyAddress('deployer'),
  ]);
  const [l1ChainId, l1RpcUrl, nodeUrl, deployerKey] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.aztecNodeUrl(),
    signerPinned || kmsKeyId ? Promise.resolve(undefined) : state.deployerKey(),
  ]);
  setIfUnset('ETHEREUM_HOST', l1RpcUrl);
  setIfUnset('AZTEC_NODE_URL', nodeUrl);
  setIfUnset('L1_CHAIN_ID', l1ChainId);
  if (deployerKey) {
    setIfUnset('L1_PRIVATE_KEY', deployerKey);
  }
  if (!signerPinned && kmsKeyId && kmsAddress) {
    setIfUnset('OXIDE_L1_KMS_KEY_ID', kmsKeyId);
    setIfUnset('OXIDE_L1_KMS_ADDRESS', kmsAddress);
  }
}

export async function hydrateProcessEnvFor(env: Env, version: string): Promise<DevConfig> {
  const st = VersionState.forEnv(env, version);

  // A caller that pinned its own L1 signer owns both slots — the registrar Lambda pins the registrar
  // key before hydrating. Filling the other slot from the deployer would make `l1Account()` prefer
  // the deployer and sign as a second identity, so neither is touched once either is set.
  const signerPinned = Boolean(process.env.L1_PRIVATE_KEY || process.env.OXIDE_L1_KMS_KEY_ID);

  // The KMS handles are read first: when the deployer key is provisioned there is no reason to pull
  // the raw one, so the secret read below is skipped on the same terms as an already-set signer.
  const [kmsKeyId, kmsAddress] = await Promise.all([st.signingKeyArn('deployer'), st.signingKeyAddress('deployer')]);

  const [l2NodeUrl, l1ChainId, l2RollupVersion, l1RpcUrl, deployerKey] = await Promise.all([
    st.aztecNodeUrl(),
    st.chainId(),
    st.rollupVersionPin(),
    st.l1RpcUrl(),
    signerPinned || kmsKeyId ? Promise.resolve(undefined) : st.deployerKey(),
  ]);
  const config: DevConfig = { l1ChainId, l1RpcUrl, l2NodeUrl, l2RollupVersion };

  // Set rather than overwrite if the caller already exported a value — useful for local testing
  // against staged AWS state without putting a real key on disk.
  setIfUnset('ETHEREUM_HOST', config.l1RpcUrl);
  setIfUnset('AZTEC_NODE_URL', config.l2NodeUrl);
  if (deployerKey) {
    setIfUnset('L1_PRIVATE_KEY', deployerKey);
  }
  // `l1Account()` prefers these over L1_PRIVATE_KEY. Exported as env vars rather than read from SSM
  // there so `config.ts` stays free of AWS state, matching how every other hydrated value reaches it.
  if (!signerPinned && kmsKeyId && kmsAddress) {
    setIfUnset('OXIDE_L1_KMS_KEY_ID', kmsKeyId);
    setIfUnset('OXIDE_L1_KMS_ADDRESS', kmsAddress);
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
    exportOutput('PORTAL_ADDRESS', portal);
  }
  if (l2Token) {
    exportOutput('L2_TOKEN_ADDRESS', l2Token);
  }
  if (enclaveUrl) {
    exportOutput('TEE_ENCLAVE_HTTP_URL', enclaveUrl);
  }
  if (token) {
    exportOutput('TOKEN_ADDRESS', token);
  }
  if (nitroValidator) {
    exportOutput('NITRO_VALIDATOR_ADDRESS', nitroValidator);
  }

  return config;
}

function setIfUnset(name: string, value: string): void {
  if (!process.env[name]) {
    process.env[name] = value;
  }
}

// The orchestrator hydrates once per step inside one process, and a forced redeploy changes the
// version's outputs between steps — a later hydrate must refresh what an earlier hydrate exported,
// or the smoke runs against the pre-redeploy stack. Only keys a hydrate itself wrote are refreshed;
// a value the caller exported before the first hydrate stays pinned (local testing against staged
// AWS state).
const hydratedOutputs = new Set<string>();

function exportOutput(name: string, value: string): void {
  if (!process.env[name] || hydratedOutputs.has(name)) {
    process.env[name] = value;
    hydratedOutputs.add(name);
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Thin function wrappers over VersionState, matching the call shapes the deploy steps use.
// ──────────────────────────────────────────────────────────────────────────────

export function devL2AccountParam(env: Env, version: string, role: VersionL2AccountRole): string {
  return VersionState.forEnv(env, version).l2AccountParam(role);
}
export function devL2AccountSecretParam(env: Env, version: string, role: VersionL2AccountRole): string {
  return VersionState.forEnv(env, version).l2AccountSecretParam(role);
}

export function readDevL2AccountAddress(
  env: Env,
  version: string,
  role: VersionL2AccountRole,
): Promise<string | undefined> {
  return VersionState.forEnv(env, version).getL2AccountAddress(role);
}

export function readDevL2AccountSecret(
  env: Env,
  version: string,
  role: VersionL2AccountRole,
): Promise<{ secret: string; salt: string } | undefined> {
  return VersionState.forEnv(env, version).getL2AccountSecret(role);
}

export function writeDevL2Account(
  env: Env,
  version: string,
  role: VersionL2AccountRole,
  account: CachedL2Account,
): Promise<void> {
  return VersionState.forEnv(env, version).writeL2Account(role, account);
}

export function repinDevL2AccountAddress(
  env: Env,
  version: string,
  role: VersionL2AccountRole,
  address: string,
): Promise<void> {
  return VersionState.forEnv(env, version).repinL2AccountAddress(role, address);
}

export function readVersionDeployment(env: Env, version: string): Promise<VersionDeployment> {
  return VersionState.forEnv(env, version).readDeployment();
}
