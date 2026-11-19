import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const probePath = fileURLToPath(new URL('../../../infra/snapshot/runtime/templates/snapshot-probe.mjs', import.meta.url));
const { probe } = await import(probePath) as { probe: (options: Record<string, unknown>) => Promise<void> };

const release = { public_url: 'https://snapshot.example', pinned_block: 160735 };

type Fault = 'none' | 'status' | 'rpc' | 'block' | 'unmounted';

async function metricsFor(fault: Fault, stateDir: string, bootstrapPath: string): Promise<Record<string, number>> {
  let sent: Array<{ MetricName: string; Value: number }> = [];
  await probe({
    bootstrapPath,
    stateDir,
    check: (name: string) => !(fault === 'unmounted' && name === 'mountpoint'),
    request: async (url: string, init?: { body?: string }) => {
      if (url.endsWith('/status')) return new Response('ok', { status: fault === 'status' ? 500 : 200 });
      if (fault === 'rpc') return new Response('', { status: 502 });
      const method = JSON.parse(init?.body ?? '{}').method;
      const result = method === 'aztec_getNodeInfo' ? { rollupVersion: 1 } : String(release.pinned_block - (fault === 'block' ? 1 : 0));
      return Response.json({ jsonrpc: '2.0', id: 1, result });
    },
    run: (_name: string, args: string[]) => {
      if (args[0] === 'ssm') return Buffer.from(JSON.stringify(release));
      sent = JSON.parse(args.at(-1)!);
      return Buffer.alloc(0);
    },
  });
  return Object.fromEntries(sent.map(metric => [metric.MetricName, metric.Value]));
}

test('snapshot probe reports each fault on the metric its alarm reads', async () => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'snapshot-probe-'));
  const bootstrapPath = path.join(work, 'bootstrap.json');
  writeFileSync(bootstrapPath, JSON.stringify({ region: 'us-east-1', release_parameter: '/release', environment: 'dev', rollup_version: '1' }));
  try {
    const cases: Array<[Fault, number, number, boolean]> = [
      ['none', 1, 1, true],
      ['status', 0, 1, true],
      ['rpc', 1, 0, true],
      ['block', 1, 0, true],
      ['unmounted', 0, 1, false],
    ];
    for (const [fault, service, endpoint, disk] of cases) {
      const metrics = await metricsFor(fault, work, bootstrapPath);
      assert.equal(metrics.ServiceHealthy, service, `${fault}: ServiceHealthy`);
      assert.equal(metrics.EndpointHealthy, endpoint, `${fault}: EndpointHealthy`);
      assert.equal('DiskFreeBytes' in metrics, disk, `${fault}: DiskFreeBytes sent`);
      if (disk) assert.ok((metrics.DiskFreeBytes ?? 0) > 0, `${fault}: DiskFreeBytes`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
