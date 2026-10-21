import { Fr } from '@aztec-labs/aztec.js/fields';

/** The fields of an app deployment that the sponsored probes use, with the bridge of its fee token. */
export interface AppDeployment {
  label: string;
  chainId: string;
  rollupVersion: string;
  teeRegistry: string;
  l2Broadcaster: string;
  operationExecutor: string;
  sipaFactory: string;
  forwardingTable: string;
  feeToken: string;
  portal: string;
  l2Token: string;
  /** The ClaimFPC of the fee-token bridge. */
  claimFpc: string;
  depositSubsidy?: string;
}

export interface AppConfig {
  manifestUrl: string;
  label: string;
  deployParameterPrefix: string;
  l1RpcUrl: string;
  aztecNodeApiKey?: string;
  /** The probe account: the JSON `{ secret, salt }` of a passkey test account with a ClaimFPC subscription. */
  account: { secret: Fr; salt: Fr };
}

export function readAppConfig(env: NodeJS.ProcessEnv): AppConfig {
  return {
    manifestUrl: required(env, 'OXIDE_DEPLOYMENT_ENV_MANIFEST_URL'),
    label: required(env, 'OXIDE_PROBE_LABEL'),
    deployParameterPrefix: required(env, 'OXIDE_PROBE_DEPLOY_PARAMETER_PREFIX'),
    l1RpcUrl: required(env, 'L1_RPC_URL'),
    aztecNodeApiKey: env.AZTEC_NODE_API_KEY?.trim() || undefined,
    account: parseAppAccount(required(env, 'OXIDE_PROBE_ACCOUNT')),
  };
}

/** The self_sipa_deposit config: the app config, the L1 funder key, and the amounts and timeout of a run. */
export interface SelfSipaConfig extends AppConfig {
  funderKey: `0x${string}`;
  bridgedAmount: bigint;
  sweepTimeoutMs: number;
}

export function readSelfSipaConfig(env: NodeJS.ProcessEnv): SelfSipaConfig {
  return {
    ...readAppConfig(env),
    funderKey: required(env, 'OXIDE_PROBE_L1_FUNDER_KEY') as `0x${string}`,
    bridgedAmount: BigInt(env.OXIDE_PROBE_SIPA_BRIDGED_AMOUNT || 1),
    sweepTimeoutMs: Number(env.OXIDE_PROBE_SWEEP_TIMEOUT_SECONDS || 1200) * 1000,
  };
}

/** Parses the JSON `{ secret, salt }` of the probe account. Throws when a field is not a field element. */
export function parseAppAccount(json: string): { secret: Fr; salt: Fr } {
  const account = JSON.parse(json) as { secret?: unknown; salt?: unknown };
  if (typeof account.secret !== 'string' || typeof account.salt !== 'string') {
    throw new Error('The probe account must be the JSON { secret, salt }');
  }
  return { secret: Fr.fromHexString(account.secret), salt: Fr.fromHexString(account.salt) };
}

/** The app deployment with `label` in a schema 5 deployment env manifest. */
export function appDeployment(manifest: unknown, label: string): AppDeployment {
  const { deployments } = manifest as { deployments?: Array<Record<string, unknown>> };
  const entry = deployments?.find(deployment => deployment.label === label);
  if (!entry || entry.deploymentType !== 'oxide-app' || !Array.isArray(entry.bridges)) {
    throw new Error(`The manifest has no app deployment for label ${label}`);
  }
  const field = (record: Record<string, unknown>, key: string) => {
    if (typeof record[key] !== 'string') {
      throw new Error(`Manifest label ${label} has no ${key}`);
    }
    return record[key];
  };
  const feeToken = field(entry, 'feeToken');
  const bridge = (entry.bridges as Record<string, unknown>[]).find(
    b => typeof b.token === 'string' && b.token.toLowerCase() === feeToken.toLowerCase(),
  );
  if (!bridge) {
    throw new Error(`Manifest label ${label} has no bridge for its fee token ${feeToken}`);
  }
  return {
    label,
    chainId: field(entry, 'chainId'),
    rollupVersion: field(entry, 'rollupVersion'),
    teeRegistry: field(entry, 'teeRegistry'),
    l2Broadcaster: field(entry, 'l2Broadcaster'),
    operationExecutor: field(entry, 'operationExecutor'),
    sipaFactory: field(entry, 'sipaFactory'),
    forwardingTable: field(entry, 'forwardingTable'),
    feeToken,
    portal: field(bridge, 'portal'),
    l2Token: field(bridge, 'l2Token'),
    claimFpc: field(bridge, 'fpcBeneficiary'),
    depositSubsidy: typeof bridge.depositSubsidy === 'string' ? bridge.depositSubsidy : undefined,
  };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}
