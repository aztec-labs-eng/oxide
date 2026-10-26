import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
    otel_metrics_endpoint: 'http://collector.oxide-otel-dev.internal:4318/v1/metrics' as string | null,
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
  assert.match(env, /^LOG_JSON=1$/m);
  assert.match(env, /L1_PRIVATE_KEY=secret/);
  assert.match(env, /OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http:\/\/collector.oxide-otel-dev.internal:4318\/v1\/metrics/);
  assert.doesNotMatch(env, /DISABLE_EXECUTION/);
  assert.equal(existsSync(path.join(runtimeDir, 'receipts')), false);
  assert.equal(existsSync(path.join(runtimeDir, 'portal-address')), false);
  let metrics: Array<{ MetricName: string; Value: number }> = [];
  await probe({
    bootstrapPath, stateDir: work,
    check: () => true,
    request: async () => new Response('i-example'),
    run: (_name: string, args: string[]) => {
      metrics = JSON.parse(args.at(-1)!);
      return Buffer.alloc(0);
    },
  });
  assert.deepEqual(metrics.map(metric => metric.MetricName), ['RelayerHealthy', 'DiskFreeBytes']);
  Object.assign(release, { payout_tokens: null, exclude_portals: null, otel_metrics_endpoint: null });
  prepare(options);
  const defaultEnv = readFileSync(path.join(runtimeDir, 'runtime.env'), 'utf8');
  assert.doesNotMatch(defaultEnv, /OXIDE_RELAYER_L1_OPERATIONS_PAYOUT_TOKENS|OXIDE_RELAYER_EXCLUDE_PORTALS|OTEL_EXPORTER_OTLP_METRICS_ENDPOINT/);
  release.manifest_url = 'http://unsafe.example/releases.json';
  assert.throws(() => prepare(options), /credential-free HTTPS/);
});
