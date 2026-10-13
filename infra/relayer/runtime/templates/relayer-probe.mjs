import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

function command(name, args) {
  const result = spawnSync(name, args, { maxBuffer: 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`${name} ${args[0]} failed`);
  return result.stdout;
}

function succeeds(name, args) {
  return spawnSync(name, args).status === 0;
}

export async function probe({
  bootstrapPath = '/etc/oxide/relayer-bootstrap.json',
  stateDir = '/var/lib/oxide-relayer',
  runtimeDir = '/run/oxide-relayer',
  run = command,
  check = succeeds,
  request = fetch,
  now = new Date(),
} = {}) {
  const bootstrap = JSON.parse(readFileSync(bootstrapPath, 'utf8'));
  const active = check('systemctl', ['is-active', '--quiet', 'oxide-relayer.service']);
  const mounted = check('mountpoint', ['-q', stateDir]);
  const ages = [];
  let pinnedHasState = false;
  try {
    const portalLine = readFileSync(`${runtimeDir}/runtime.env`, 'utf8').split('\n')
      .find(line => line.startsWith('OXIDE_PORTAL='));
    const portal = portalLine?.slice('OXIDE_PORTAL='.length).toLowerCase();
    const dbPath = `${stateDir}/oxide-relayer-${portal}.sqlite3`;
    pinnedHasState = mounted && !!portal && existsSync(dbPath);
    if (pinnedHasState) {
      const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
      try {
        for (const row of db.prepare("SELECT last_polled_at FROM log_cursors WHERE source = 'l1OperationBroadcaster'").all()) {
          const polled = Date.parse(row.last_polled_at);
          if (Number.isFinite(polled)) ages.push(Math.max(0, (now.getTime() - polled) / 1000));
        }
      } finally {
        db.close();
      }
    }
  } catch {
    // Missing or unreadable state is reported as a stale cursor.
  }

  const stat = mounted ? statfsSync(stateDir) : null;
  const diskFree = stat ? stat.bavail * stat.bsize : 0;
  const metadata = 'http://169.254.169.254/latest';
  const tokenResponse = await request(`${metadata}/api/token`, {
    method: 'PUT',
    headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' },
    signal: AbortSignal.timeout(2000),
  });
  if (!tokenResponse.ok) throw new Error('Instance metadata token request failed');
  const token = await tokenResponse.text();
  const instanceResponse = await request(`${metadata}/meta-data/instance-id`, {
    headers: { 'X-aws-ec2-metadata-token': token },
    signal: AbortSignal.timeout(2000),
  });
  if (!instanceResponse.ok) throw new Error('Instance metadata request failed');
  const instanceId = await instanceResponse.text();
  const dimensions = [
    { Name: 'Environment', Value: bootstrap.environment },
    { Name: 'InstanceId', Value: instanceId },
  ];
  // The pin may be excluded or filtered by payout token, so it may legitimately have no worker database.
  // The deploy checks require a start log for every selected worker.
  const metrics = [
    { MetricName: 'RelayerHealthy', Dimensions: dimensions, Value: Number(active && mounted), Unit: 'Count' },
    { MetricName: 'CursorAgeSeconds', Dimensions: dimensions, Value: ages.length ? Math.max(...ages) : pinnedHasState ? 86400 : 0, Unit: 'Seconds' },
    { MetricName: 'DiskFreeBytes', Dimensions: dimensions, Value: diskFree, Unit: 'Bytes' },
  ];
  run('aws', ['cloudwatch', 'put-metric-data', '--region', bootstrap.region, '--namespace', 'Oxide/Relayer', '--metric-data', JSON.stringify(metrics)]);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  probe().catch(error => {
    console.error(error instanceof Error ? error.message : 'Relayer probe failed');
    process.exitCode = 1;
  });
}
