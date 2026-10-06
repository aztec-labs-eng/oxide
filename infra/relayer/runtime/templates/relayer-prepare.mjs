import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function command(name, args, options = {}) {
  const result = spawnSync(name, args, { maxBuffer: 16 * 1024 * 1024, ...options });
  if (result.error || result.status !== 0) throw new Error(`${name} ${args[0]} failed`);
  return result.stdout;
}

function awsJson(run, ...args) {
  return JSON.parse(run('aws', [...args, '--output', 'json']).toString('utf8'));
}

function secret(run, secretId, region) {
  const value = awsJson(run, 'secretsmanager', 'get-secret-value', '--secret-id', secretId, '--region', region).SecretString?.trim();
  if (!value) throw new Error('A required relayer secret is empty');
  return value;
}

function variable(run, name, region) {
  const value = awsJson(run, 'ssm', 'get-parameter', '--name', name, '--region', region).Parameter?.Value?.trim();
  if (!value) throw new Error('A required relayer variable is empty');
  return value;
}

function envLine(name, value) {
  if (typeof value !== 'string' || !value || /[\r\n\0]/.test(value)) {
    throw new Error(`An invalid value was supplied for ${name}`);
  }
  return `${name}=${value}\n`;
}

function receipt(run, bucket, prefix, ref, region) {
  const { path, sha256 } = ref ?? {};
  if (typeof path !== 'string' || !path.startsWith(`${prefix}deployments/`) || !/^[A-Za-z0-9/._-]+$/.test(path) || path.includes('..')) {
    throw new Error('Invalid receipt path');
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || !path.endsWith(`/${sha256}.json`)) {
    throw new Error('Receipt path is not content addressed');
  }
  const body = run('aws', ['s3', 'cp', `s3://${bucket}/${path}`, '-', '--region', region]);
  if (createHash('sha256').update(body).digest('hex') !== sha256) {
    throw new Error(`Receipt SHA-256 differs from its reference: ${path}`);
  }
  return body;
}

function atomicWrite(path, value, mode = 0o600) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(temporary, 'wx', mode);
    writeFileSync(fd, value);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temporary)) rmSync(temporary);
  }
}

export function prepare({
  bootstrapPath = '/etc/oxide/relayer-bootstrap.json',
  stateDir = '/var/lib/oxide-relayer',
  runtimeDir = '/run/oxide-relayer',
  run = command,
  isMount = path => spawnSync('mountpoint', ['-q', path]).status === 0,
} = {}) {
  const bootstrap = JSON.parse(readFileSync(bootstrapPath, 'utf8'));
  const region = bootstrap.region;
  const release = JSON.parse(awsJson(run, 'ssm', 'get-parameter', '--name', bootstrap.release_parameter, '--region', region).Parameter.Value);
  if (!/^[^/]+\.amazonaws\.com\/[^@]+@sha256:[0-9a-f]{64}$/.test(release.image_uri)) {
    throw new Error('Release image must be an ECR image pinned by SHA-256 digest');
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(release.portal_address)) throw new Error('Invalid Portal address');
  if (!/^[a-z0-9][a-z0-9.-]{2,62}$/.test(release.catalog_bucket)) throw new Error('Invalid catalog bucket');
  const prefix = release.catalog_prefix;
  if (typeof prefix !== 'string' || !/^[A-Za-z0-9/._-]+\/$/.test(prefix) || prefix.includes('..')) {
    throw new Error('Invalid catalog prefix');
  }
  const receipts = Object.fromEntries(
    ['bridge', 'channel', 'fleet'].map(name => [name, receipt(run, release.catalog_bucket, prefix, release.receipts[name], region)]),
  );
  if (JSON.parse(receipts.bridge.toString('utf8')).portal?.toLowerCase() !== release.portal_address.toLowerCase()) {
    throw new Error('Bridge receipt Portal differs from the release Portal');
  }
  const manifestUrl = release.manifest_url;
  if (manifestUrl != null) {
    let url;
    try {
      url = new URL(manifestUrl);
    } catch {
      throw new Error('Deployment manifest must use credential-free HTTPS');
    }
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
      throw new Error('Deployment manifest must use credential-free HTTPS');
    }
  }
  if (!isMount(stateDir)) throw new Error('Relayer state volume is not mounted');

  const secrets = bootstrap.secret_arns;
  const submissionEnabled = release.submission_enabled;
  if (typeof submissionEnabled !== 'boolean') throw new Error('Invalid submission setting');
  const payoutToken = release.payout_token;
  if (typeof payoutToken !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(payoutToken)) throw new Error('Invalid payout token');
  const lines = [
    envLine('AWS_REGION', region),
    envLine('OXIDE_BRIDGE_RECEIPT', '/receipts/bridge.json'),
    envLine('OXIDE_CHANNEL_RECEIPT', '/receipts/channel.json'),
    envLine('OXIDE_FLEET_RECEIPT', '/receipts/fleet.json'),
    envLine('READ_L1_RPC_URL', secret(run, secrets['l1-rpc-url'], region)),
    envLine('AZTEC_NODE_URL', variable(run, bootstrap.aztec_node_url_parameter, region)),
    envLine('OXIDE_RELAYER_MODES', submissionEnabled ? 'l1-operations,fpc-funding' : 'l1-operations'),
    envLine('DISABLE_EXECUTION', submissionEnabled ? 'false' : 'true'),
    envLine('OXIDE_RELAYER_STATE_PATH', '/data/oxide-relayer-{portal}.sqlite3'),
    // Without this the relayer defaults to the Portal's underlying, which for a Sky bridge is sUSDS while tips
    // arrive in DAI; the payout would never be counted or forwarded.
    envLine('OXIDE_RELAYER_L1_OPERATIONS_PAYOUT_TOKENS', payoutToken),
  ];
  if (manifestUrl != null) lines.push(envLine('OXIDE_DEPLOYMENT_ENV_MANIFEST_URL', manifestUrl));
  if (release.allow_unprofitable) lines.push(envLine('OXIDE_RELAYER_ALLOW_UNPROFITABLE', 'true'));
  lines.push(envLine('AZTEC_NODE_API_KEY', secret(run, secrets['aztec-node-api-key'], region)));
  if (submissionEnabled) {
    lines.push(envLine('OXIDE_RELAYER_SIGNER', 'env'));
    lines.push(envLine('L1_PRIVATE_KEY', secret(run, secrets['l1-private-key'], region)));
  }

  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const receiptDir = `${runtimeDir}/receipts`;
  mkdirSync(receiptDir, { recursive: true, mode: 0o755 });
  for (const [name, body] of Object.entries(receipts)) atomicWrite(`${receiptDir}/${name}.json`, body, 0o644);
  atomicWrite(`${runtimeDir}/runtime.env`, lines.join(''));
  atomicWrite(`${runtimeDir}/image-uri`, `${release.image_uri}\n`);
  atomicWrite(`${runtimeDir}/portal-address`, `${release.portal_address.toLowerCase()}\n`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    prepare();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Relayer preparation failed');
    process.exitCode = 1;
  }
}
