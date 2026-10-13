import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
  if (!/^0x[0-9a-fA-F]{40}$/.test(release.portal)) throw new Error('Invalid Portal address');
  const manifestUrl = release.manifest_url;
  let url;
  try { url = new URL(manifestUrl); } catch { throw new Error('Deployment manifest must use credential-free HTTPS'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || manifestUrl.includes('@')) {
    throw new Error('Deployment manifest must use credential-free HTTPS');
  }
  const addressList = (value, name) => {
    if (value == null) return null;
    if (!Array.isArray(value) || value.length === 0 ||
        !value.every(item => typeof item === 'string' && /^0x[0-9a-fA-F]{40}$/.test(item))) {
      throw new Error(`Invalid ${name}`);
    }
    return value.map(item => item.toLowerCase()).join(',');
  };
  const payoutTokens = addressList(release.payout_tokens, 'payout tokens');
  const excludePortals = addressList(release.exclude_portals, 'exclude Portals');
  // The deployer selected these Portals from the manifest and policy. The probe checks their cursors.
  const servedPortals = release.served_portals;
  if (!Array.isArray(servedPortals) ||
      !servedPortals.every(item => typeof item === 'string' && /^0x[0-9a-fA-F]{40}$/.test(item))) {
    throw new Error('Invalid served Portals');
  }
  if (!isMount(stateDir)) throw new Error('Relayer state volume is not mounted');

  const secrets = bootstrap.secret_arns;
  const lines = [
    envLine('AWS_REGION', region),
    envLine('READ_L1_RPC_URL', secret(run, secrets['l1-rpc-url'], region)),
    envLine('AZTEC_NODE_URL', variable(run, bootstrap.aztec_node_url_parameter, region)),
    envLine('OXIDE_RELAYER_MODES', 'l1-operations,fpc-funding'),
    envLine('OXIDE_RELAYER_STATE_PATH', '/data/oxide-relayer-{portal}.sqlite3'),
    envLine('OXIDE_DEPLOYMENT_ENV_MANIFEST_URL', manifestUrl),
    envLine('OXIDE_PORTAL', release.portal.toLowerCase()),
    envLine('OXIDE_RELAYER_SIGNER', 'env'),
    envLine('L1_PRIVATE_KEY', secret(run, secrets['l1-private-key'], region)),
  ];
  if (payoutTokens) lines.push(envLine('OXIDE_RELAYER_L1_OPERATIONS_PAYOUT_TOKENS', payoutTokens));
  if (excludePortals) lines.push(envLine('OXIDE_RELAYER_EXCLUDE_PORTALS', excludePortals));
  if (release.allow_unprofitable) lines.push(envLine('OXIDE_RELAYER_ALLOW_UNPROFITABLE', 'true'));
  lines.push(envLine('AZTEC_NODE_API_KEY', secret(run, secrets['aztec-node-api-key'], region)));
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  atomicWrite(`${runtimeDir}/runtime.env`, lines.join(''));
  atomicWrite(`${runtimeDir}/image-uri`, `${release.image_uri}\n`);
  atomicWrite(`${runtimeDir}/served-portals.json`, JSON.stringify(servedPortals.map(portal => portal.toLowerCase())));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    prepare();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Relayer preparation failed');
    process.exitCode = 1;
  }
}
