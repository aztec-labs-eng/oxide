import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { hex } from './fixtures.js';

const modulePath = fileURLToPath(new URL('../../../infra/relayer/runtime/templates/relayer-prepare.mjs', import.meta.url));
const { prepare } = await import(modulePath) as { prepare: (options: Record<string, unknown>) => void };
const probePath = fileURLToPath(new URL('../../../infra/relayer/runtime/templates/relayer-probe.mjs', import.meta.url));
const { probe } = await import(probePath) as { probe: (options: Record<string, unknown>) => Promise<void> };

test('host prepare writes manifest, pin and optional policy without receipt files', async t => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'relayer-host-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const bootstrapPath = path.join(work, 'bootstrap.json');
  const runtimeDir = path.join(work, 'runtime');
  writeFileSync(bootstrapPath, JSON.stringify({
    region: 'eu-west-2', release_parameter: '/release', aztec_node_url_parameter: '/node',
    secret_arns: { 'l1-rpc-url': '/rpc', 'aztec-node-api-key': '/api', 'l1-private-key': '/key' },
  }));
  const release = {
    image_uri: `test.amazonaws.com/oxide@sha256:${'a'.repeat(64)}`,
    manifest_url: 'https://oxide.dev.zk.money/v1/dev/releases.json',
    portal: hex('1', 40), payout_tokens: [hex('2', 40)], exclude_portals: [hex('3', 40)],
    served_portals: [] as string[],
  };
  const run = (_name: string, args: string[]) => {
    if (args[0] === 'ssm') return Buffer.from(JSON.stringify({ Parameter: { Value: args.includes('/release') ? JSON.stringify(release) : 'https://node.example' } }));
    return Buffer.from(JSON.stringify({ SecretString: args.includes('/rpc') ? 'https://rpc.example' : 'secret' }));
  };
  const options = { bootstrapPath, runtimeDir, stateDir: work, run, isMount: () => true };
  prepare(options);
  const env = readFileSync(path.join(runtimeDir, 'runtime.env'), 'utf8');
  assert.match(env, /OXIDE_DEPLOYMENT_ENV_MANIFEST_URL=https:\/\/oxide.dev.zk.money\/v1\/dev\/releases.json/);
  assert.match(env, new RegExp(`OXIDE_PORTAL=${release.portal}`));
  assert.match(env, new RegExp(`OXIDE_RELAYER_L1_OPERATIONS_PAYOUT_TOKENS=${release.payout_tokens[0]}`));
  assert.match(env, new RegExp(`OXIDE_RELAYER_EXCLUDE_PORTALS=${release.exclude_portals[0]}`));
  assert.match(env, /OXIDE_RELAYER_MODES=l1-operations,fpc-funding/);
  assert.match(env, /OXIDE_RELAYER_SIGNER=env/);
  assert.match(env, /L1_PRIVATE_KEY=secret/);
  assert.doesNotMatch(env, /DISABLE_EXECUTION/);
  assert.equal(existsSync(path.join(runtimeDir, 'receipts')), false);
  assert.equal(existsSync(path.join(runtimeDir, 'portal-address')), false);
  assert.deepEqual(JSON.parse(readFileSync(path.join(runtimeDir, 'served-portals.json'), 'utf8')), []);
  let metrics: Array<{ MetricName: string; Value: number }> = [];
  await probe({
    bootstrapPath, runtimeDir, stateDir: work,
    check: () => true,
    request: async () => new Response('i-example'),
    run: (_name: string, args: string[]) => {
      metrics = JSON.parse(args.at(-1)!);
      return Buffer.alloc(0);
    },
  });
  assert.equal(metrics.find(metric => metric.MetricName === 'CursorAgeSeconds')?.Value, 0);
  Object.assign(release, { payout_tokens: null, exclude_portals: null });
  prepare(options);
  const defaultEnv = readFileSync(path.join(runtimeDir, 'runtime.env'), 'utf8');
  assert.doesNotMatch(defaultEnv, /OXIDE_RELAYER_L1_OPERATIONS_PAYOUT_TOKENS|OXIDE_RELAYER_EXCLUDE_PORTALS/);
  release.manifest_url = 'http://unsafe.example/releases.json';
  assert.throws(() => prepare(options), /credential-free HTTPS/);
});

test('host prepare requires the served Portals', t => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'relayer-host-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const bootstrapPath = path.join(work, 'bootstrap.json');
  writeFileSync(bootstrapPath, JSON.stringify({
    region: 'eu-west-2', release_parameter: '/release', aztec_node_url_parameter: '/node',
    secret_arns: { 'l1-rpc-url': '/rpc', 'aztec-node-api-key': '/api', 'l1-private-key': '/key' },
  }));
  const release: Record<string, unknown> = {
    image_uri: `test.amazonaws.com/oxide@sha256:${'a'.repeat(64)}`,
    manifest_url: 'https://oxide.dev.zk.money/v1/dev/releases.json',
    portal: hex('1', 40),
  };
  const run = () => Buffer.from(JSON.stringify({ Parameter: { Value: JSON.stringify(release) } }));
  const options = { bootstrapPath, runtimeDir: path.join(work, 'runtime'), stateDir: work, run, isMount: () => true };
  assert.throws(() => prepare(options), /Invalid served Portals/);
  release.served_portals = ['not-an-address'];
  assert.throws(() => prepare(options), /Invalid served Portals/);
});

// Runs the probe against a runtime directory and state directory, and returns the cursor age it reports.
async function cursorAge(
  work: string,
  served: string[] | undefined,
  cursors: Record<string, string | undefined>,
  { active = true, startedAt = new Date('2026-01-01T00:00:00Z'), now = new Date('2026-01-01T01:00:00Z') } = {},
): Promise<number | undefined> {
  const runtimeDir = path.join(work, 'runtime');
  const stateDir = path.join(work, 'state');
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const bootstrapPath = path.join(work, 'bootstrap.json');
  writeFileSync(bootstrapPath, JSON.stringify({ region: 'eu-west-2', environment: 'dev' }));
  if (served) {
    const servedPath = path.join(runtimeDir, 'served-portals.json');
    writeFileSync(servedPath, JSON.stringify(served));
    utimesSync(servedPath, startedAt, startedAt);
  }
  for (const [portal, polledAt] of Object.entries(cursors)) {
    const db = new DatabaseSync(path.join(stateDir, `oxide-relayer-${portal}.sqlite3`));
    db.exec('CREATE TABLE log_cursors (source TEXT PRIMARY KEY, last_polled_at TEXT)');
    if (polledAt) {
      db.prepare('INSERT INTO log_cursors VALUES (?, ?)').run('l1OperationBroadcaster', polledAt);
    }
    db.close();
  }
  let metrics: Array<{ MetricName: string; Value: number }> = [];
  await probe({
    bootstrapPath, runtimeDir, stateDir, now,
    check: (name: string) => name !== 'systemctl' || active,
    request: async () => new Response('i-example'),
    run: (_name: string, args: string[]) => {
      metrics = JSON.parse(args.at(-1)!);
      return Buffer.alloc(0);
    },
  });
  return metrics.find(metric => metric.MetricName === 'CursorAgeSeconds')?.Value;
}

test('host probe checks only the served Portals', async t => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'relayer-probe-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const [pinned, historical, excluded] = [hex('1', 40), hex('2', 40), hex('3', 40)];
  const fresh = '2026-01-01T00:59:00Z';

  // A skipped pin still has a database, but it has no cursor and is not served.
  assert.equal(await cursorAge(work, [historical], { [pinned]: undefined, [historical]: fresh }), 60);
  // A stalled historical worker is reported.
  assert.equal(await cursorAge(work, [pinned, historical], { [pinned]: fresh, [historical]: '2026-01-01T00:30:00Z' }), 1800);
  // A database left from a Portal that is no longer served is ignored.
  assert.equal(await cursorAge(work, [pinned], { [pinned]: fresh, [excluded]: '2025-12-01T00:00:00Z' }), 60);
  // A served worker that has not polled since the start counts from the start.
  assert.equal(await cursorAge(work, [pinned], { [pinned]: '2025-12-01T00:00:00Z' }), 3600);
  assert.equal(await cursorAge(work, [historical], {}), 3600);
  // No served Portal means no cursor to check.
  assert.equal(await cursorAge(work, [], { [pinned]: undefined }), 0);
  // A running service without its served Portals is stale; a stopped one is not.
  assert.equal(await cursorAge(work, undefined, {}), 86400);
  assert.equal(await cursorAge(work, undefined, {}, { active: false }), 0);
});
