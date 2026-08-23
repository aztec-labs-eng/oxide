import {
  type CachedL2Account,
  type Env,
  ProtocolVersionState,
  type VersionDeployment,
  type VersionL2AccountRole,
} from './state.js';

export type { CachedL2Account, Env, VersionDeployment, VersionL2AccountRole };

const SUPPORTED_ENVS: readonly Env[] = ['dev', 'staging', 'prod'];

export function requireEnv(value: string): Env {
  if (!SUPPORTED_ENVS.includes(value as Env)) {
    throw new Error(`env '${value}' not supported. Supported: ${SUPPORTED_ENVS.join(', ')}.`);
  }
  return value as Env;
}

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

export interface DevConfig {
  l1ChainId: string;
  l1RpcUrl: string;
  l2NodeUrl: string;
  l2RollupVersion: string;
}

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
  const st = ProtocolVersionState.forEnv(env, version);

  const signerPinned = Boolean(process.env.L1_PRIVATE_KEY || process.env.OXIDE_L1_KMS_KEY_ID);

  const [kmsKeyId, kmsAddress] = await Promise.all([st.signingKeyArn('deployer'), st.signingKeyAddress('deployer')]);

  const [l2NodeUrl, l1ChainId, l2RollupVersion, l1RpcUrl, deployerKey] = await Promise.all([
    st.aztecNodeUrl(),
    st.chainId(),
    st.rollupVersionPin(),
    st.l1RpcUrl(),
    signerPinned || kmsKeyId ? Promise.resolve(undefined) : st.deployerKey(),
  ]);
  const config: DevConfig = { l1ChainId, l1RpcUrl, l2NodeUrl, l2RollupVersion };

  setIfUnset('ETHEREUM_HOST', config.l1RpcUrl);
  setIfUnset('AZTEC_NODE_URL', config.l2NodeUrl);
  if (deployerKey) {
    setIfUnset('L1_PRIVATE_KEY', deployerKey);
  }
  if (!signerPinned && kmsKeyId && kmsAddress) {
    setIfUnset('OXIDE_L1_KMS_KEY_ID', kmsKeyId);
    setIfUnset('OXIDE_L1_KMS_ADDRESS', kmsAddress);
  }
  setIfUnset('L1_CHAIN_ID', config.l1ChainId);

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

const hydratedOutputs = new Set<string>();

function exportOutput(name: string, value: string): void {
  if (!process.env[name] || hydratedOutputs.has(name)) {
    process.env[name] = value;
    hydratedOutputs.add(name);
  }
}

export function devL2AccountParam(env: Env, version: string, role: VersionL2AccountRole): string {
  return ProtocolVersionState.forEnv(env, version).l2AccountParam(role);
}
export function devL2AccountSecretParam(env: Env, version: string, role: VersionL2AccountRole): string {
  return ProtocolVersionState.forEnv(env, version).l2AccountSecretParam(role);
}

export function readDevL2AccountAddress(
  env: Env,
  version: string,
  role: VersionL2AccountRole,
): Promise<string | undefined> {
  return ProtocolVersionState.forEnv(env, version).getL2AccountAddress(role);
}

export function readDevL2AccountSecret(
  env: Env,
  version: string,
  role: VersionL2AccountRole,
): Promise<{ secret: string; salt: string } | undefined> {
  return ProtocolVersionState.forEnv(env, version).getL2AccountSecret(role);
}

export function writeDevL2Account(
  env: Env,
  version: string,
  role: VersionL2AccountRole,
  account: CachedL2Account,
): Promise<void> {
  return ProtocolVersionState.forEnv(env, version).writeL2Account(role, account);
}

export function repinDevL2AccountAddress(
  env: Env,
  version: string,
  role: VersionL2AccountRole,
  address: string,
): Promise<void> {
  return ProtocolVersionState.forEnv(env, version).repinL2AccountAddress(role, address);
}

export function readVersionDeployment(env: Env, version: string): Promise<VersionDeployment> {
  return ProtocolVersionState.forEnv(env, version).readDeployment();
}
