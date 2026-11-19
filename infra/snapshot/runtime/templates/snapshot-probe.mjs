import { spawnSync } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function command(name, args) {
  const result = spawnSync(name, args, { maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`${name} ${args[0]} failed`);
  return result.stdout;
}

function succeeds(name, args) {
  return spawnSync(name, args).status === 0;
}

async function ok(promise) {
  try {
    return await promise;
  } catch {
    return false;
  }
}

async function rpc(request, url, method) {
  const response = await request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: [] }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`${method} returned HTTP ${response.status}`);
  const body = await response.json();
  if (body.error !== undefined || body.result === undefined) throw new Error(`${method} returned an error`);
  return body.result;
}

// The public checks go out through the NAT gateway and back in through DNS, CloudFront, the WAF and the ALB.
async function endpointHealthy(request, release) {
  const nodeInfo = await rpc(request, release.public_url, 'aztec_getNodeInfo');
  const blockNumber = await rpc(request, release.public_url, 'aztec_getBlockNumber');
  return typeof nodeInfo === 'object' && nodeInfo !== null && Number(blockNumber) === release.pinned_block;
}

export async function probe({
  bootstrapPath = '/etc/oxide/snapshot-bootstrap.json',
  stateDir = '/var/lib/oxide-snapshot',
  run = command,
  check = succeeds,
  request = fetch,
} = {}) {
  const bootstrap = JSON.parse(readFileSync(bootstrapPath, 'utf8'));
  const parameter = run('aws', ['ssm', 'get-parameter', '--region', bootstrap.region, '--name', bootstrap.release_parameter, '--query', 'Parameter.Value', '--output', 'text']);
  const release = JSON.parse(parameter.toString('utf8'));
  const active = check('systemctl', ['is-active', '--quiet', 'oxide-snapshot.service']);
  const mounted = check('mountpoint', ['-q', stateDir]);
  const status = await ok(request('http://127.0.0.1:8080/status', { signal: AbortSignal.timeout(5000) }).then(response => response.ok));
  const endpoint = await ok(endpointHealthy(request, release));

  const stat = mounted ? statfsSync(stateDir) : null;
  const dimensions = [
    { Name: 'Environment', Value: bootstrap.environment },
    { Name: 'RollupVersion', Value: bootstrap.rollup_version },
  ];
  const metrics = [
    { MetricName: 'ServiceHealthy', Dimensions: dimensions, Value: Number(active && mounted && status), Unit: 'Count' },
    { MetricName: 'EndpointHealthy', Dimensions: dimensions, Value: Number(endpoint), Unit: 'Count' },
  ];
  if (stat) metrics.push({ MetricName: 'DiskFreeBytes', Dimensions: dimensions, Value: stat.bavail * stat.bsize, Unit: 'Bytes' });
  run('aws', ['cloudwatch', 'put-metric-data', '--region', bootstrap.region, '--namespace', 'Oxide/Snapshot', '--metric-data', JSON.stringify(metrics)]);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  probe().catch(error => {
    console.error(error instanceof Error ? error.message : 'Snapshot probe failed');
    process.exitCode = 1;
  });
}
