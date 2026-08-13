import {
  type CachedL2Account,
  type DeploymentEnv,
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
 * Every deployment env pulls its inputs from AWS under its own `/oxide/<deployment-env>/…` scope. Behavior
 * differences between the deployment envs live in the `deployment_env_profile.ts` capability table, not in
 * deployment env literals here.
 */

export type { CachedL2Account, DeploymentEnv, L2AccountRole, VersionDeployment };

// Every member of `DeploymentEnv`. The type widening and this list have to move together: the type
// is what lets `sandbox` be written, this is what lets it be *read* — `requireDeploymentEnv` runs
// inside the registrar Lambda on every enclave launch, so an env missing here fails registration on
// a fleet that otherwise came up clean.
const SUPPORTED_DEPLOYMENT_ENVS: readonly DeploymentEnv[] = ['dev', 'staging', 'prod', 'sandbox'];

/** Validate a bare deployment env value against the supported whitelist. Throws on any unknown value. */
export function requireDeploymentEnv(value: string): DeploymentEnv {
  if (!SUPPORTED_DEPLOYMENT_ENVS.includes(value as DeploymentEnv)) {
    throw new Error(`deployment env '${value}' not supported. Supported: ${SUPPORTED_DEPLOYMENT_ENVS.join(', ')}.`);
  }
  return value as DeploymentEnv;
}

/**
 * Read `--deployment-env <value>` from argv and validate it. Throws when the flag is absent or the value is
 * unknown — a deployment env is never inferred.
 */
export function parseDeploymentEnvFlag(argv: readonly string[]): DeploymentEnv {
  const idx = argv.indexOf('--deployment-env');
  if (idx === -1) {
    throw new Error('--deployment-env is required (one of: ' + SUPPORTED_DEPLOYMENT_ENVS.join(', ') + ')');
  }
  const value = argv[idx + 1];
  if (!value) {
    throw new Error('--deployment-env requires a value (one of: ' + SUPPORTED_DEPLOYMENT_ENVS.join(', ') + ')');
  }
  return requireDeploymentEnv(value);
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
 * Per-deployment-env config resolved for the hydrate. `l1RpcUrl` comes from Secrets Manager (it embeds an API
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
 * Inject a version's config into `process.env` so the `env.ts` getters (`ethereumHost()`,
 * `l1PrivateKey()`, `nodeUrl()`, `portalAddress()`, …) resolve without
 * threading addresses on argv. Inputs come from `/oxide/<deployment-env>/versions/<version>/*` plus the shared
 * `/oxide/<deployment-env>/l1/*` handles, and that version's outputs (portal, l2-token, enclave-url) are
 * exported too. The deployer key is fetched only when the caller has not already pinned
 * `L1_PRIVATE_KEY` — a caller with its own signer (the registrar) must not pull a higher-authority
 * key into memory just to discard it.
 *
 * Returns the resolved {@link DevConfig} so callers (e.g. the rollup-version drift guard) can read
 * the SSM-pinned values directly.
 */
export async function hydrateProcessEnvFor(deploymentEnv: DeploymentEnv, version: string): Promise<DevConfig> {
  const st = VersionState.forDeploymentEnv(deploymentEnv, version);

  // The KMS handles are read first: when the deployer key is provisioned there is no reason to pull
  // the raw one, so the secret read below is skipped on the same terms as an already-set signer.
  const [kmsKeyId, kmsAddress] = await Promise.all([st.signingKeyArn('deployer'), st.signingKeyAddress('deployer')]);

  const [l2NodeUrl, l1ChainId, l2RollupVersion, l1RpcUrl, deployerKey] = await Promise.all([
    st.aztecNodeUrl(),
    st.chainId(),
    st.rollupVersionPin(),
    st.l1RpcUrl(),
    process.env.L1_PRIVATE_KEY || kmsKeyId ? Promise.resolve(undefined) : st.deployerKey(),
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
  // there so `env.ts` stays free of AWS state, matching how every other hydrated value reaches it.
  if (kmsKeyId && kmsAddress) {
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

export function devL2AccountParam(deploymentEnv: DeploymentEnv, version: string, role: L2AccountRole): string {
  return VersionState.forDeploymentEnv(deploymentEnv, version).l2AccountParam(role);
}
export function devL2AccountSecretParam(deploymentEnv: DeploymentEnv, version: string, role: L2AccountRole): string {
  return VersionState.forDeploymentEnv(deploymentEnv, version).l2AccountSecretParam(role);
}

export function readDevL2AccountAddress(
  deploymentEnv: DeploymentEnv,
  version: string,
  role: L2AccountRole,
): Promise<string | undefined> {
  return VersionState.forDeploymentEnv(deploymentEnv, version).getL2AccountAddress(role);
}

export function readDevL2AccountSecret(
  deploymentEnv: DeploymentEnv,
  version: string,
  role: L2AccountRole,
): Promise<{ secret: string; salt: string } | undefined> {
  return VersionState.forDeploymentEnv(deploymentEnv, version).getL2AccountSecret(role);
}

export function writeDevL2Account(
  deploymentEnv: DeploymentEnv,
  version: string,
  role: L2AccountRole,
  account: CachedL2Account,
): Promise<void> {
  return VersionState.forDeploymentEnv(deploymentEnv, version).writeL2Account(role, account);
}

export function repinDevL2AccountAddress(
  deploymentEnv: DeploymentEnv,
  version: string,
  role: L2AccountRole,
  address: string,
): Promise<void> {
  return VersionState.forDeploymentEnv(deploymentEnv, version).repinL2AccountAddress(role, address);
}

export function readVersionDeployment(deploymentEnv: DeploymentEnv, version: string): Promise<VersionDeployment> {
  return VersionState.forDeploymentEnv(deploymentEnv, version).readDeployment();
}
