import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function command(name, args, options = {}) {
  const result = spawnSync(name, args, { encoding: 'utf8', maxBuffer: 1024 * 1024, ...options });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr.trim() || `${name} failed`);
  return result.stdout.trim();
}

export async function probe({ configPath = '/etc/oxide/probe.json', run = command, request = fetch } = {}) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const aws = (...args) => run('aws', [...args, '--region', config.region]);
  const metric = (name, value) => aws(
    'cloudwatch', 'put-metric-data', '--namespace', 'Oxide/Resolver',
    '--metric-name', name, '--value', String(value),
    '--dimensions', `Environment=${config.environment},OperatorId=${config.operator_id}`,
  );

  let healthy = 0;
  try {
    const response = await request('http://127.0.0.1:8081/health', { signal: AbortSignal.timeout(5000) });
    healthy = Number(response.status === 200);
  } catch {
    // The health metric still reports failure when the service cannot answer.
  }
  metric('WatcherHealthy', healthy);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  probe().catch(error => {
    console.error(error instanceof Error ? error.message : 'Error');
    process.exitCode = 1;
  });
}
