import { Attributes, Metrics, initTelemetry } from '@oxide/telemetry';

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { type PublicClient, createPublicClient, formatUnits, http } from 'viem';

import { type DeploymentManifest, readL1Stats } from './l1_stats.js';

const SERVICE_NAME = 'oxide-l1-observer';

export async function handler(): Promise<void> {
  const config = readConfig(process.env);
  const [rpcUrl, manifest] = await Promise.all([readSecret(config.secretId), readManifest(config.manifestUrl)]);
  await publishL1Stats({
    client: createPublicClient({ transport: http(rpcUrl, { batch: true }) }),
    manifest,
    serviceVersion: config.serviceVersion,
  });
}

interface Config {
  manifestUrl: string;
  secretId: string;
  serviceVersion: string;
}

function readConfig(env: NodeJS.ProcessEnv): Config {
  return {
    manifestUrl: requiredEnv(env, 'OXIDE_DEPLOYMENT_ENV_MANIFEST_URL'),
    secretId: requiredEnv(env, 'OXIDE_L1_OBSERVER_L1_RPC_SECRET_ID'),
    serviceVersion: requiredEnv(env, 'OXIDE_L1_OBSERVER_VERSION'),
  };
}

export async function publishL1Stats(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  serviceVersion: string;
}): Promise<void> {
  const stats = await readL1Stats(args.client, args.manifest);
  const telemetry = await initTelemetry({ serviceName: SERVICE_NAME, serviceVersion: args.serviceVersion });
  const meter = telemetry.getMeter(SERVICE_NAME);
  const tokenAttributes = { [Attributes.L1_OBSERVER_TOKEN_SYMBOL.name]: stats.tokenSymbol };
  meter
    .createGauge(Metrics.L1_OBSERVER_PORTAL_ESCROW_BALANCE)
    .record(formatTokenAmount(stats.totalPortalBalance, stats.decimals), tokenAttributes);
  meter
    .createGauge(Metrics.L1_OBSERVER_ACTIVE_PORTAL_ESCROW_BALANCE)
    .record(formatTokenAmount(stats.activePortalBalance, stats.decimals), tokenAttributes);
  meter
    .createGauge(Metrics.L1_OBSERVER_RETIRED_PORTAL_ESCROW_BALANCE)
    .record(formatTokenAmount(stats.retiredPortalBalance, stats.decimals), tokenAttributes);
  meter.createGauge(Metrics.L1_OBSERVER_SIPA_DEPLOYED).record(stats.deployedSipaCount);
  meter.createGauge(Metrics.L1_OBSERVER_ACCOUNT_DEPLOYED).record(stats.deployedAccountCount);
  await telemetry.flush();
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

async function readSecret(secretId: string): Promise<string> {
  const result = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: secretId }));
  const value = result.SecretString?.trim();
  if (!value || !/^https?:\/\//.test(value)) {
    throw new Error(`secret ${secretId} is not an HTTP(S) URL`);
  }
  return value;
}

async function readManifest(url: string): Promise<DeploymentManifest> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`manifest fetch returned HTTP ${response.status}`);
  }
  const manifest = (await response.json()) as DeploymentManifest;
  if (manifest.schemaVersion !== '3') {
    throw new Error(`unsupported manifest schema version: ${manifest.schemaVersion}`);
  }
  return manifest;
}

function formatTokenAmount(amount: bigint, decimals: number): number {
  return Number(formatUnits(amount, decimals));
}
