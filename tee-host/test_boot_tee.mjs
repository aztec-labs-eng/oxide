import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const boot = path.join(root, 'tee-host/bin/boot-tee');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const pcr = letter => letter.repeat(96);

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'oxide-host-test-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  const source = path.join(dir, 'source');
  mkdirSync(source);
  const manifestPath = path.join(source, 'release.json');
  const eifPath = path.join(source, 'oxide.eif');
  const bundlePath = path.join(dir, 'proxy.bundle');
  const eif = Buffer.from('test EIF bytes');
  writeFileSync(eifPath, eif);
  const bridgeContext = {
    PORTAL_ADDRESS: `0x${'1'.repeat(40)}`,
    L1_CHAIN_ID: '1',
    L2_TOKEN_ADDRESS: `0x${'2'.repeat(64)}`,
    ROLLUP_VERSION: '0',
  };
  const measurements = { PCR0: pcr('A'), PCR1: pcr('B'), PCR2: pcr('C') };
  const sourceCommit = 'a'.repeat(40);
  const eifKey = `artifacts/enclave/${sourceCommit}/${hash(eif)}/oxide.eif`;
  const manifest = {
    schemaVersion: 1, sourceCommit, bridgeContext, measurements,
    eifObjectKey: eifKey, eifSha256: hash(eif),
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const files = {
    'package.json': Buffer.from(JSON.stringify({ name: '@oxide/tee-proxy', type: 'module' })).toString('base64'),
    'dest/framing.js': Buffer.from('export const frame = x => x;').toString('base64'),
    'dest/proxy.js': Buffer.from('console.log("proxy");').toString('base64'),
  };
  const bundle = Buffer.from(JSON.stringify({ schemaVersion: 1, files }));
  writeFileSync(bundlePath, bundle);
  const descriptor = {
    schemaVersion: 2, awsRegion: 'eu-west-2', releaseId: 'test-release',
    manifest: { bucket: 'test-bucket', key: 'release.json', versionId: 'v1', sha256: hash(readFileSync(manifestPath)) },
    eif: { bucket: 'test-bucket', key: eifKey, sha256: hash(eif) },
    measurements, sourceCommit, bridgeContext,
    hostRuntimeBundle: { bucket: 'test-bucket', key: 'host.tar.gz', versionId: 'v1', sha256: '1'.repeat(64) },
    proxyBundle: { bucket: 'test-bucket', key: 'proxy.bundle', versionId: 'v1', sha256: hash(bundle) },
    hostProxyPort: 3000, enclaveCpuCount: 2, enclaveMemoryMiB: 2048,
  };
  const descriptorPath = path.join(dir, 'descriptor.json');
  writeFileSync(descriptorPath, JSON.stringify(descriptor));
  const fake = `#!/usr/bin/env node
const fs = require('node:fs');
const cmd = require('node:path').basename(process.argv[1]);
const args = process.argv.slice(2);
if (cmd === 'aws') {
  const key = args[args.indexOf('--key') + 1];
  if (key === 'release.json' && args[args.indexOf('--version-id') + 1] !== 'v1') process.exit(4);
  fs.copyFileSync(key === 'release.json' ? process.env.FAKE_MANIFEST : process.env.FAKE_EIF, args.at(-1));
} else if (cmd === 'nitro-cli') {
  process.stdout.write(JSON.stringify({ Measurements: {
    PCR0: process.env.FAKE_PCR0 || '${measurements.PCR0}',
    PCR1: '${measurements.PCR1}', PCR2: '${measurements.PCR2}'
  } }));
} else if (cmd === 'systemctl') {
  fs.appendFileSync(process.env.FAKE_SYSTEMCTL_LOG, args.join(' ') + '\\n');
}
`;
  for (const name of ['aws', 'nitro-cli', 'systemctl']) {
    writeFileSync(path.join(bin, name), fake, { mode: 0o755 });
  }
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_MANIFEST: manifestPath,
    FAKE_EIF: eifPath,
    FAKE_SYSTEMCTL_LOG: path.join(dir, 'systemctl.log'),
    OXIDE_TEE_DESCRIPTOR: descriptorPath,
    OXIDE_TEE_PROXY_BUNDLE: bundlePath,
    OXIDE_TEE_STATE_DIR: path.join(dir, 'state'),
    OXIDE_TEE_RUN_DIR: path.join(dir, 'run'),
    OXIDE_TEE_PROXY_DIR: path.join(dir, 'installed-proxy'),
    OXIDE_TEE_ALLOCATOR_PATH: path.join(dir, 'allocator.yaml'),
  };
  const execute = () => spawnSync(process.execPath, [boot, 'prepare'], { env, encoding: 'utf8' });
  return { dir, env, descriptor, descriptorPath, manifestPath, bundlePath, execute };
}

test('valid pinned release reaches the launch gate', () => {
  const f = fixture();
  const result = f.execute();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.dir, 'state/oxide.eif'), 'utf8'), 'test EIF bytes');
  assert.ok(existsSync(path.join(f.dir, 'installed-proxy/dest/proxy.js')));
  assert.equal(JSON.parse(readFileSync(path.join(f.dir, 'run/verified.json'))).releaseId, 'test-release');
  assert.match(readFileSync(f.env.FAKE_SYSTEMCTL_LOG, 'utf8'), /restart nitro-enclaves-allocator.service/);
});

test('changed manifest bytes stop before launch', () => {
  const f = fixture();
  writeFileSync(f.manifestPath, '{}');
  const result = f.execute();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /manifest SHA256 mismatch/);
  assert.ok(!existsSync(path.join(f.dir, 'run/verified.json')));
  assert.ok(!existsSync(f.env.FAKE_SYSTEMCTL_LOG));
});

test('wrong manifest version stops before launch', () => {
  const f = fixture();
  f.descriptor.manifest.versionId = 'v2';
  writeFileSync(f.descriptorPath, JSON.stringify(f.descriptor));
  const result = f.execute();
  assert.notEqual(result.status, 0);
  assert.ok(!existsSync(path.join(f.dir, 'run/verified.json')));
});

test('manifest with a different bridge context stops before launch', () => {
  const f = fixture();
  const manifest = JSON.parse(readFileSync(f.manifestPath, 'utf8'));
  manifest.bridgeContext.ROLLUP_VERSION = '1';
  writeFileSync(f.manifestPath, JSON.stringify(manifest));
  f.descriptor.manifest.sha256 = hash(readFileSync(f.manifestPath));
  writeFileSync(f.descriptorPath, JSON.stringify(f.descriptor));
  const result = f.execute();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /manifest ROLLUP_VERSION mismatch/);
  assert.ok(!existsSync(path.join(f.dir, 'run/verified.json')));
});

test('changed EIF bytes stop before launch', () => {
  const f = fixture();
  writeFileSync(f.env.FAKE_EIF, 'changed EIF');
  const result = f.execute();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /eif SHA256 mismatch/);
  assert.ok(!existsSync(path.join(f.dir, 'run/verified.json')));
});

test('EIF PCR mismatch stops before launch', () => {
  const f = fixture();
  f.env.FAKE_PCR0 = pcr('D');
  const result = f.execute();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /EIF PCR0 mismatch/);
  assert.ok(!existsSync(path.join(f.dir, 'run/verified.json')));
  assert.ok(!existsSync(f.env.FAKE_SYSTEMCTL_LOG));
});

test('changed proxy bytes stop before launch', () => {
  const f = fixture();
  writeFileSync(f.bundlePath, '{}');
  const result = f.execute();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /proxy bundle SHA256 mismatch/);
  assert.ok(!existsSync(path.join(f.dir, 'run/verified.json')));
  assert.ok(!existsSync(f.env.FAKE_SYSTEMCTL_LOG));
});

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 60; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('timed out waiting for child process');
}

test('bridge uses Nitro assigned CID and supervisor terminates its enclave', async () => {
  const f = fixture();
  assert.equal(f.execute().status, 0);
  const bin = path.join(f.dir, 'bin');
  const nitroLog = path.join(f.dir, 'nitro.log');
  const socatLog = path.join(f.dir, 'socat.log');
  writeFileSync(path.join(bin, 'nitro-cli'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_NITRO_LOG, args.join(' ') + '\\n');
const id = 'i-test-enc-test';
if (args[0] === 'run-enclave') {
  process.stdout.write('Started enclave\\n' + JSON.stringify({EnclaveID: id, EnclaveCID: 27}));
} else if (args[0] === 'describe-enclaves') {
  const running = fs.existsSync(process.env.FAKE_NITRO_RUNNING);
  process.stdout.write(JSON.stringify(running ? [{EnclaveID: id, EnclaveCID: 27, State: 'RUNNING', Flags: 'NONE'}] : []));
} else if (args[0] === 'terminate-enclave') {
  fs.rmSync(process.env.FAKE_NITRO_RUNNING, {force: true});
}
`, { mode: 0o755 });
  writeFileSync(path.join(bin, 'systemd-notify'), `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.FAKE_NOTIFY_LOG, process.argv.slice(2).join(' '));
`, { mode: 0o755 });
  writeFileSync(path.join(bin, 'socat'), `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.FAKE_SOCAT_LOG, process.argv.slice(2).join(' '));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const env = {
    ...f.env,
    FAKE_NITRO_LOG: nitroLog,
    FAKE_NITRO_RUNNING: path.join(f.dir, 'nitro-running'),
    FAKE_NOTIFY_LOG: path.join(f.dir, 'notify.log'),
    FAKE_SOCAT_LOG: socatLog,
  };
  const supervisor = spawn(process.execPath, [boot, 'enclave'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let supervisorError = '';
  supervisor.stderr.on('data', chunk => { supervisorError += chunk; });
  let bridgeProcess;
  try {
    await waitFor(() => existsSync(nitroLog) && readFileSync(nitroLog, 'utf8').includes('run-enclave'));
    writeFileSync(env.FAKE_NITRO_RUNNING, '1');
    await waitFor(() => existsSync(path.join(f.dir, 'run/enclave.json')));
    assert.equal(JSON.parse(readFileSync(path.join(f.dir, 'run/enclave.json'))).cid, 27);
    bridgeProcess = spawn(process.execPath, [boot, 'bridge'], { env, stdio: 'ignore' });
    await waitFor(() => existsSync(socatLog));
    assert.match(readFileSync(socatLog, 'utf8'), /VSOCK-CONNECT:27:5000/);
    assert.doesNotMatch(readFileSync(nitroLog, 'utf8'), /--debug-mode/);
  } catch (error) {
    throw new Error(`${error.message}; fixture=${f.dir}; supervisor=${supervisorError}`);
  } finally {
    bridgeProcess?.kill('SIGTERM');
    supervisor.kill('SIGTERM');
    if (existsSync(nitroLog) && readFileSync(nitroLog, 'utf8').includes('run-enclave')) {
      await waitFor(() => readFileSync(nitroLog, 'utf8').includes('terminate-enclave'));
    }
  }
  assert.ok(!existsSync(path.join(f.dir, 'run/enclave.json')));
});
