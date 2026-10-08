import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { address, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { environmentName } from '../lib/environment.js';
import { type CatalogRef } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import { parseRevisionRef, sameRef } from '../lib/unit_record.js';

export type Json = Record<string, unknown>;
export type Receipts = { bridge: CatalogRef; channel: CatalogRef; fleet: CatalogRef };
export type Config = Json & {
  environment: string;
  relayer_id: string;
  aws_region: string;
  state_bucket: string;
  catalog_bucket: string;
  catalog_prefix: string;
  aztec_node_url_parameter: string;
  catalog_kms_key_arn: string;
  portal_address: string;
  receipts: Receipts;
  deployment_env_manifest_url?: string;
};
export type Context = { config: Config; configFile: string; out: string };

const stateScript = path.join(root, 'deployer/bash/relayer/relayer_state.sh');
const secretEnvironment: Record<string, string> = {
  'l1-rpc-url': 'RELAYER_L1_RPC_URL',
  'aztec-node-api-key': 'RELAYER_AZTEC_NODE_API_KEY',
  'l1-private-key': 'RELAYER_L1_PRIVATE_KEY',
};

export function field(value: unknown, name: string, pattern?: RegExp): string {
  return stringField(value, name, pattern);
}

export function configAt(file: string): Config {
  const data = record(parseJson(readFileSync(file), 'relayer deployment config'), 'relayer deployment config');
  const environment = field(data.environment, 'environment', environmentName);
  const relayer_id = parseUnitId('relayer', data.relayer_id);
  const aws_region = field(data.aws_region, 'AWS region', /^[a-z]{2}-[a-z]+-[0-9]$/);
  const state_bucket = field(data.state_bucket, 'state bucket', /^[a-z0-9][a-z0-9.-]{2,62}$/);
  const catalog_bucket = field(data.catalog_bucket, 'catalog bucket', /^[a-z0-9][a-z0-9.-]{2,62}$/);
  const catalog_prefix = field(data.catalog_prefix, 'catalog prefix', /^[A-Za-z0-9/._-]+\/$/);
  const aztec_node_url_parameter = field(data.aztec_node_url_parameter, 'Aztec node URL parameter', /^\/[A-Za-z0-9/._-]+$/);
  const catalog_kms_key_arn = field(data.catalog_kms_key_arn, 'catalog KMS key', /^arn:aws:kms:/);
  const portal_address = field(data.portal_address, 'Portal', address).toLowerCase();
  const receipts = parseReceipts(data.receipts, environment);
  const deployment_env_manifest_url =
    data.deployment_env_manifest_url === undefined ? undefined : manifestUrl(data.deployment_env_manifest_url);
  requireValue(
    !process.env.TARGET_ENVIRONMENT || process.env.TARGET_ENVIRONMENT === environment,
    'workflow environment differs from config',
  );
  requireValue(
    !process.env.RELAYER_ID || process.env.RELAYER_ID === relayer_id,
    'workflow relayer ID differs from config',
  );
  requireValue(!process.env.AWS_REGION || process.env.AWS_REGION === aws_region, 'AWS region differs from config');
  return {
    ...data,
    environment,
    relayer_id,
    aws_region,
    state_bucket,
    catalog_bucket,
    catalog_prefix,
    aztec_node_url_parameter,
    catalog_kms_key_arn,
    portal_address,
    receipts,
    ...(deployment_env_manifest_url ? { deployment_env_manifest_url } : {}),
  };
}

export function manifestUrl(value: unknown): string {
  const text = field(value, 'manifest URL');
  const url = new URL(text);
  requireValue(
    url.protocol === 'https:' && !url.username && !url.password && !text.includes('@'),
    'manifest URL must be credential-free HTTPS',
  );
  return text;
}

export function parseReceipts(value: unknown, environment: string): Receipts {
  const refs = record(value, 'receipt references');
  return {
    bridge: parseRevisionRef(refs.bridge, environment, 'bridge').ref,
    channel: parseRevisionRef(refs.channel, environment, 'channel').ref,
    fleet: parseRevisionRef(refs.fleet, environment, 'fleet').ref,
  };
}

export function sameReceipts(a: Receipts, b: Receipts): boolean {
  return (['bridge', 'channel', 'fleet'] as const).every(name => sameRef(a[name], b[name]));
}

export function context(args: string[], usage: string, extra = 0): Context {
  requireValue(args.length >= 2 && args.length <= 2 + extra, 'usage: ' + usage);
  const configFile = path.resolve(args[0]!);
  const config = configAt(configFile);
  const out = path.resolve(args[1]!);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  return { config, configFile, out };
}

export function save(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

export function aws(config: { aws_region: string }, args: string[]): Json {
  const result = run('aws', [...args, '--region', config.aws_region, '--output', 'json', '--no-cli-pager'], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return record(parseJson(result.stdout, 'AWS ' + args[0] + ' response'), 'AWS response');
}

export function state(ctx: Context, mode: 'check' | 'foundation' | 'runtime' | 'both'): void {
  run('bash', [stateScript, ctx.configFile, ctx.out, mode], { toStderr: true });
}

export function outputs(ctx: Context, kind: 'foundation' | 'runtime'): Json {
  return record(
    parseJson(readFileSync(path.join(ctx.out, kind + '-outputs.json')), kind + ' outputs'),
    kind + ' outputs',
  );
}

export function outputValue(data: Json, name: string): unknown {
  return record(data[name], name + ' output').value;
}

export function secretValue(name: string): string {
  const environment = secretEnvironment[name]!;
  const supplied = process.env[environment];
  const file = process.env[environment + '_FILE'];
  requireValue(!supplied || !file, 'set only ' + environment + ' or ' + environment + '_FILE');
  if (supplied) return supplied;
  if (file) return field(readFileSync(path.resolve(file), 'utf8'), environment + '_FILE value');
  return '';
}

export function outputValues(data: Json): Json {
  return Object.fromEntries(Object.keys(data).map(name => [name, outputValue(data, name)]));
}
