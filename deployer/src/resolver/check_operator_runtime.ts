import { readFileSync } from 'node:fs';

import { parseJson, record, requireValue, run, stringField } from '../lib/commands.js';

async function publicHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const response = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(10_000) });
      if (response.ok) {
        const body = record(await response.json(), 'gateway health response');
        requireValue(body.status === 'ok', 'gateway health response is not ready');
        return;
      }
    } catch {
      // CloudFront and Lambda can take time to become reachable after apply.
    }
    await new Promise(resolve => setTimeout(resolve, 15_000));
  }
  throw new Error(`gateway health did not become reachable at ${url}`);
}

function watcherHealth(instance: string): void {
  const parameters = JSON.stringify({
    commands: [
      'set -e',
      'mountpoint -q /var/lib/oxide-resolver',
      'systemctl is-active --quiet oxide-resolver-watcher.service',
      'for attempt in $(seq 1 12); do curl -fsS http://127.0.0.1:8081/health >/dev/null && break; sleep 5; done',
      'curl -fsS http://127.0.0.1:8081/health >/dev/null',
      'systemctl start oxide-resolver-probe.service',
    ],
  });
  const commandId = run('aws', [
    'ssm',
    'send-command',
    '--instance-ids',
    instance,
    '--document-name',
    'AWS-RunShellScript',
    '--parameters',
    parameters,
    '--query',
    'Command.CommandId',
    '--output',
    'text',
    '--no-cli-pager',
  ]).stdout.trim();
  run('aws', ['ssm', 'wait', 'command-executed', '--command-id', commandId, '--instance-id', instance], {
    toStderr: true,
  });
  const invocation = record(
    parseJson(
      run('aws', [
        'ssm',
        'get-command-invocation',
        '--command-id',
        commandId,
        '--instance-id',
        instance,
        '--output',
        'json',
        '--no-cli-pager',
      ]).stdout,
      'watcher check',
    ),
    'watcher check',
  );
  requireValue(invocation.Status === 'Success', `watcher check failed: ${String(invocation.Status)}`);
}

// The operator's gateway answers its public health check and its watcher passes the local probe. The contract links
// they serve are name-core's, and name-core checks them when it publishes.
export async function checkOperatorRuntime(
  runtime: Record<string, unknown>,
  mode: 'static' | 'live',
): Promise<Record<string, unknown>> {
  const publicUrl = stringField(runtime.public_url, 'public gateway URL');
  const watcherInstanceId = stringField(runtime.watcher_instance_id, 'watcher instance ID');
  const observed = { publicUrl, watcherInstanceId, live: mode === 'live' };
  if (mode === 'static') return observed;
  await publicHealth(publicUrl);
  watcherHealth(watcherInstanceId);
  console.error('Gateway health and watcher probe passed.');
  return observed;
}

// check_operator_runtime RUNTIME_OUTPUT_JSON {static|live}
export async function checkOperatorRuntimeCommand(args: string[]): Promise<void> {
  const [runtimeFile, mode, ...extra] = args;
  requireValue(
    runtimeFile && (mode === 'static' || mode === 'live') && extra.length === 0,
    'usage: check_operator_runtime RUNTIME_OUTPUT_JSON {static|live}',
  );
  const outputs = record(parseJson(readFileSync(runtimeFile), 'resolver runtime outputs'), 'resolver runtime outputs');
  const runtime = Object.fromEntries(Object.entries(outputs).map(([key, value]) => [key, record(value, key).value]));
  console.log(JSON.stringify(await checkOperatorRuntime(runtime, mode), null, 2));
}
