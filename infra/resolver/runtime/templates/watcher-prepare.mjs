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

function envLine(name, value) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name) || typeof value !== 'string' || !value || /[\r\n\0]/.test(value)) {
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

// The watcher release is its image digest and nonsecret environment. The container reads its secrets from
// Secrets Manager by the ARNs in that environment; no secret value passes through this host script.
export function prepare({
  bootstrapPath = '/etc/oxide/resolver-bootstrap.json',
  dataDir = '/var/lib/oxide-resolver',
  runtimeDir = '/run/oxide-resolver',
  run = command,
  isMount = path => spawnSync('mountpoint', ['-q', path]).status === 0,
} = {}) {
  const bootstrap = JSON.parse(readFileSync(bootstrapPath, 'utf8'));
  const region = bootstrap.region;
  const release = JSON.parse(awsJson(run, 'ssm', 'get-parameter', '--name', bootstrap.release_parameter, '--region', region).Parameter.Value);
  if (!/^[^/]+\.amazonaws\.com\/[^@]+@sha256:[0-9a-f]{64}$/.test(release.image_uri)) {
    throw new Error('Release image must be an ECR image pinned by SHA-256 digest');
  }
  const environment = release.watcher_env;
  if (!environment || typeof environment !== 'object' || Array.isArray(environment)) {
    throw new Error('Release has no watcher environment');
  }
  if (!isMount(dataDir)) throw new Error('Watcher index volume is not mounted');
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  atomicWrite(`${runtimeDir}/resolver.env`, Object.entries(environment).map(([name, value]) => envLine(name, value)).join(''));
  atomicWrite(`${runtimeDir}/image-uri`, `${release.image_uri}\n`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    prepare();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Watcher preparation failed');
    process.exitCode = 1;
  }
}
