import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function command(name, args, options = {}) {
  const result = spawnSync(name, args, { encoding: 'utf8', maxBuffer: 1024 * 1024, ...options });
  if (result.error || result.status !== 0) throw new Error(`${name} ${args[0]} failed`);
  return result.stdout.trim();
}

export async function probe({ configPath = '/etc/oxide/probe.json', run = command, request = fetch } = {}) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const aws = (...args) => run('aws', [...args, '--region', config.region]);
  const secret = id => aws('secretsmanager', 'get-secret-value', '--secret-id', id, '--query', 'SecretString', '--output', 'text');
  const metric = (name, value) => aws(
    'cloudwatch', 'put-metric-data', '--namespace', 'Oxide/Resolver',
    '--metric-name', name, '--value', String(value),
    '--dimensions', `Name=Environment,Value=${config.environment}`,
  );

  let healthy = 0;
  try {
    const response = await request('http://127.0.0.1:8081/health', { signal: AbortSignal.timeout(5000) });
    healthy = Number(response.status === 200);
  } catch {
    // The health metric still reports failure when the service cannot answer.
  }
  metric('WatcherHealthy', healthy);

  try {
    const db = new URL(secret(config.db_url_secret));
    const psqlEnv = {
      ...process.env,
      PGHOST: db.hostname.replace(/^\[|\]$/g, ''),
      PGPORT: String(db.port || 5432),
      PGUSER: decodeURIComponent(db.username),
      PGPASSWORD: decodeURIComponent(db.password),
      PGDATABASE: db.pathname.slice(1),
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: '/etc/oxide/rds-ca.pem',
    };
    const schema = config.db_schema;
    if (typeof schema !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(schema)) throw new Error('Invalid schema');
    const query = `SELECT EXTRACT(EPOCH FROM now() - h.last_successful_poll_at)::bigint, c.block FROM "${schema}".watcher_heartbeat h CROSS JOIN "${schema}".last_scanned_block c`;
    const result = run('psql', ['-At', '-c', query], { env: psqlEnv, timeout: 10000 });
    const fields = result.split('|');
    if (fields.length !== 2 || fields.some(field => !/^-?\d+$/.test(field))) throw new Error('Invalid cursor result');
    const [age, cursor] = fields.map(Number);
    if (!Number.isSafeInteger(age) || !Number.isSafeInteger(cursor)) throw new Error('Invalid cursor result');
    metric('WatcherAgeSeconds', Math.max(0, age));

    const response = await request(secret(config.l1_url_secret), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error('L1 RPC failed');
    const tipHex = (await response.json()).result;
    if (typeof tipHex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(tipHex)) throw new Error('Invalid L1 tip');
    const tip = Number.parseInt(tipHex, 16);
    if (!Number.isSafeInteger(tip)) throw new Error('Invalid L1 tip');
    metric('WatcherScanLagBlocks', Math.max(0, tip - cursor));
  } catch (error) {
    // Missing points breach the alarms. Never log the database or RPC secret URL.
    throw new Error(error instanceof Error ? error.constructor.name : 'Error');
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  probe().catch(error => {
    console.error(error instanceof Error ? error.message : 'Error');
    process.exitCode = 1;
  });
}
