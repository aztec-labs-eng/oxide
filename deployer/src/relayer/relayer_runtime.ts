import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { bytes32, parseJson, record, requireValue, root, run } from '../lib/commands.js';
import {
  type Config,
  type Context,
  type Json,
  aws,
  context,
  field,
  outputs,
  outputValue,
  outputValues,
  secretValue,
  state,
} from './common.js';
import { pinnedRelease, readReleases, selectReleases } from './selection.js';

const instancePattern = /^i-[a-f0-9]+$/;

function requiredSecret(config: { aws_region: string }, arn: string, name: string): void {
  const result = aws(config, ['secretsmanager', 'get-secret-value', '--secret-id', arn]);
  requireValue(typeof result.SecretString === 'string' && result.SecretString.length > 0, name + ' is not seeded');
}

function secretArns(ctx: Context): Json {
  state(ctx, 'foundation');
  return record(outputValue(outputs(ctx, 'foundation'), 'secret_arns'), 'secret ARNs');
}

function checkSecrets(ctx: Context, requireSigner: boolean): void {
  const arns = secretArns(ctx);
  for (const name of ['l1-rpc-url']) {
    requiredSecret(ctx.config, field(arns[name], name + ' ARN'), name);
  }
  const node = aws(ctx.config, [
    'ssm',
    'get-parameter',
    '--name',
    ctx.config.aztec_node_url_parameter,
  ]);
  requireValue(
    typeof record(node.Parameter, 'Aztec node parameter').Value === 'string' &&
      String(record(node.Parameter, 'Aztec node parameter').Value).length > 0,
    'AZTEC_NODE_URL is not seeded',
  );
  requiredSecret(ctx.config, field(arns['aztec-node-api-key'], 'Aztec key ARN'), 'aztec-node-api-key');
  if (requireSigner) {
    requiredSecret(ctx.config, field(arns['l1-private-key'], 'signer ARN'), 'l1-private-key');
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitHost(config: { aws_region: string }, instance: string): Promise<void> {
  requireValue(instancePattern.test(instance), 'invalid relayer instance ID');
  run('aws', ['ec2', 'wait', 'instance-status-ok', '--instance-ids', instance, '--region', config.aws_region], {
    toStderr: true,
  });
  for (let attempt = 0; attempt < 36; attempt++) {
    const data = aws(config, [
      'ssm',
      'describe-instance-information',
      '--filters',
      'Key=InstanceIds,Values=' + instance,
    ]);
    const items = data.InstanceInformationList;
    if (Array.isArray(items) && record(items[0] ?? {}, 'SSM host').PingStatus === 'Online') return;
    await sleep(10_000);
  }
  throw new Error('instance did not register with SSM: ' + instance);
}

async function ssm(config: { aws_region: string }, instance: string, commands: string[]): Promise<string> {
  const sent = aws(config, [
    'ssm',
    'send-command',
    '--instance-ids',
    instance,
    '--document-name',
    'AWS-RunShellScript',
    '--timeout-seconds',
    '600',
    '--parameters',
    JSON.stringify({ commands }),
  ]);
  const commandId = field(record(sent.Command, 'SSM command').CommandId, 'SSM command ID');
  for (let attempt = 0; attempt < 72; attempt++) {
    const invocation = run(
      'aws',
      [
        'ssm',
        'get-command-invocation',
        '--command-id',
        commandId,
        '--instance-id',
        instance,
        '--region',
        config.aws_region,
        '--output',
        'json',
        '--no-cli-pager',
      ],
      { allowFailure: true },
    );
    if (invocation.status !== 0) {
      requireValue(
        invocation.stderr.includes('InvocationDoesNotExist'),
        'SSM invocation failed: ' + invocation.stderr.trim(),
      );
      await sleep(5_000);
      continue;
    }
    const result = record(parseJson(invocation.stdout, 'SSM invocation'), 'SSM invocation');
    if (result.Status === 'Success') return String(result.StandardOutputContent ?? '');
    if (['Failed', 'Cancelled', 'TimedOut', 'DeliveryTimedOut', 'ExecutionTimedOut'].includes(String(result.Status))) {
      throw new Error('SSM command failed: ' + String(result.StandardErrorContent ?? result.Status));
    }
    await sleep(5_000);
  }
  throw new Error('SSM command timed out on ' + instance);
}

function metric(
  config: RelayerHost,
  instance: string,
  name: string,
  statistic: 'Minimum' | 'Maximum',
  start: string,
): number | undefined {
  const data = aws(config, [
    'cloudwatch',
    'get-metric-statistics',
    '--namespace',
    'Oxide/Relayer',
    '--metric-name',
    name,
    '--dimensions',
    'Name=Environment,Value=' + config.environment,
    'Name=InstanceId,Value=' + instance,
    '--start-time',
    start,
    '--end-time',
    new Date().toISOString(),
    '--period',
    '60',
    '--statistics',
    statistic,
  ]);
  const points = Array.isArray(data.Datapoints) ? data.Datapoints : [];
  const sorted = points
    .map(item => record(item, name + ' datapoint'))
    .sort((a, b) => String(a.Timestamp).localeCompare(String(b.Timestamp)));
  const value = sorted.at(-1)?.[statistic];
  return typeof value === 'number' ? value : undefined;
}

export function checkRelayerSecrets(args: string[]): void {
  const ctx = context(args, 'relayer_check_secrets CONFIG_JSON OUT_DIR [require-signer]', 1);
  const flags = args.slice(2);
  requireValue(
    flags.every(flag => flag === 'require-signer'),
    'invalid secret flag',
  );
  checkSecrets(ctx, flags.includes('require-signer'));
  console.log('Required relayer secrets have current, nonempty values');
}

export async function startRelayer(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_start CONFIG_JSON OUT_DIR');
  checkSecrets(ctx, false);
  state(ctx, 'runtime');
  const instance = field(outputValue(outputs(ctx, 'runtime'), 'instance_id'), 'instance ID', instancePattern);
  await waitHost(ctx.config, instance);
  // The host reads its release only on service start, so a redeploy onto a running relayer must restart it.
  const started = await ssm(ctx.config, instance, [
    'set -e',
    'mountpoint -q /var/lib/oxide-relayer',
    'systemctl enable oxide-relayer.service',
    'systemctl restart oxide-relayer.service',
    'systemctl is-active --quiet oxide-relayer.service',
    'date -d "$(systemctl show -p ActiveEnterTimestamp --value oxide-relayer.service)" +%s%3N',
  ]);
  await requireWorkerStarts(ctx.config, field(outputValue(outputs(ctx, 'foundation'), 'log_group_name'), 'log group'),
    field(started.trim().split('\n').at(-1), 'service start time', /^[0-9]{13}$/));
  console.log('Relayer service started on ' + instance);
}

export async function selectedPortals(config: Config): Promise<string[]> {
  const entries = await readReleases(config.manifest_url);
  const pinned = pinnedRelease(entries, config.portal);
  requireValue(pinned.rollupVersion === config.rollup_version, 'pinned entry changed L2');
  return selectReleases(entries, pinned, config.policy).selected.map(entry => entry.portal);
}

async function requireWorkerStarts(config: Config, group: string, since: string): Promise<string[]> {
  const portals = await selectedPortals(config);
  for (const portal of portals) {
    let found = false;
    for (let attempt = 0; attempt < 36; attempt++) {
      const logs = aws(config, ['logs', 'filter-log-events', '--log-group-name', group,
        '--filter-pattern', '"deployment worker started"', '--start-time', since]);
      found = Array.isArray(logs.events) && logs.events.some(event => {
        const message = record(event, 'log event').message;
        return typeof message === 'string' && message.includes('deployment worker started') &&
          message.toLowerCase().includes('portal=' + portal);
      });
      if (found) break;
      await sleep(10_000);
    }
    requireValue(found, `no deployment worker started for ${portal}`);
  }
  return portals;
}

export async function restartRelayer(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_restart CONFIG_JSON OUT_DIR');
  state(ctx, 'runtime');
  const instance = field(outputValue(outputs(ctx, 'runtime'), 'instance_id'), 'instance ID', instancePattern);
  await waitHost(ctx.config, instance);
  await ssm(ctx.config, instance, [
    'set -e',
    'mountpoint -q /var/lib/oxide-relayer',
    'systemctl restart oxide-relayer.service',
    'systemctl is-active --quiet oxide-relayer.service',
  ]);
  console.log('Relayer service restarted on ' + instance);
}

// The fields of a relayer deployment that identify its host and what it must be running.
export type RelayerHost = {
  aws_region: string;
  environment: string;
  relayer_id: string;
  portal: string;
  manifest_url: string;
  rollup_version: string;
  policy: Config['policy'];
  cursor_age_alarm_seconds?: unknown;
};

// Requires the relayer host to run the recorded image against the recorded Portal and report fresh health metrics.
// `foundation` and `runtime` are Terraform output values, as a relayer receipt records them.
export async function requireRelayerRunning(
  config: RelayerHost,
  foundation: Json,
  runtime: Json,
  mode: 'sync' | 'submission',
): Promise<{ instance: string; group: string; age: number; portals: string[] }> {
  const instance = field(runtime.instance_id, 'instance ID', instancePattern);
  const image = field(runtime.image_uri, 'image URI', /^[A-Za-z0-9./_:@-]+$/);
  const group = field(foundation.log_group_name, 'log group');
  if (mode === 'submission') {
    requireValue(runtime.submission_enabled === true, 'submission is disabled in runtime state');
  }
  await waitHost(config, instance);
  const commands = [
    'set -e',
    'mountpoint -q /var/lib/oxide-relayer',
    'systemctl is-active --quiet oxide-relayer.service',
    'test "$(cat /run/oxide-relayer/image-uri)" = ' + JSON.stringify(image),
    'grep -qx ' + JSON.stringify('OXIDE_PORTAL=' + config.portal) + ' /run/oxide-relayer/runtime.env',
    'systemctl start oxide-relayer-probe.service',
  ];
  if (mode === 'submission') commands.push('grep -qx DISABLE_EXECUTION=false /run/oxide-relayer/runtime.env');
  const running = await ssm(config, instance, [...commands,
    'date -d "$(systemctl show -p ActiveEnterTimestamp --value oxide-relayer.service)" +%s%3N']);
  const startedAt = field(running.trim().split('\n').at(-1), 'service start time', /^[0-9]{13}$/);
  const start = new Date(Date.now() - 120_000).toISOString();
  const maxAge = typeof config.cursor_age_alarm_seconds === 'number' ? config.cursor_age_alarm_seconds : 600;
  let healthy: number | undefined;
  let age: number | undefined;
  for (let attempt = 0; attempt < 24; attempt++) {
    healthy = metric(config, instance, 'RelayerHealthy', 'Minimum', start);
    age = metric(config, instance, 'CursorAgeSeconds', 'Maximum', start);
    if (healthy === 1 && age !== undefined && age >= 0 && age < maxAge) break;
    await sleep(10_000);
  }
  requireValue(
    healthy === 1 && age !== undefined && age >= 0 && age < maxAge,
    'relayer health/cursor metrics are not ready',
  );
  let streams = 0;
  for (let attempt = 0; attempt < 12; attempt++) {
    const logs = aws(config, ['logs', 'describe-log-streams', '--log-group-name', group]);
    streams = Array.isArray(logs.logStreams) ? logs.logStreams.length : 0;
    if (streams > 0) break;
    await sleep(10_000);
  }
  requireValue(streams > 0, 'relayer has not written a CloudWatch log stream');
  const portals = await requireWorkerStarts(config as Config, group, startedAt);
  return { instance, group, age, portals };
}

export async function checkRelayer(args: string[]): Promise<string[]> {
  const ctx = context(args, 'relayer_check CONFIG_JSON OUT_DIR sync|submission', 1);
  const mode = args[2];
  requireValue(mode === 'sync' || mode === 'submission', 'expected sync or submission check');
  state(ctx, 'both');
  const { group, age, portals } = await requireRelayerRunning(
    ctx.config,
    outputValues(outputs(ctx, 'foundation')),
    outputValues(outputs(ctx, 'runtime')),
    mode,
  );
  const operation = process.env.RELAYER_EXPECTED_OPERATION_ID;
  if (operation) {
    field(operation, 'operation ID', bytes32);
    const rpc = secretValue('l1-rpc-url');
    requireValue(rpc, 'L1 RPC is required to verify operation receipt');
    const startMs = field(
      readFileSync(path.join(ctx.out, 'submission-start-ms'), 'utf8').trim(),
      'submission start time',
      /^[0-9]{13}$/,
    );
    let verifiedTx: string | undefined;
    for (let attempt = 0; attempt < 60; attempt++) {
      const events = aws(ctx.config, [
        'logs',
        'filter-log-events',
        '--log-group-name',
        group,
        '--filter-pattern',
        operation,
        '--start-time',
        startMs,
      ]);
      const found = Array.isArray(events.events)
        ? events.events
            .map(event => record(event, 'log event'))
            .find(
              event =>
                typeof event.message === 'string' &&
                event.message.includes('l1_operation_executed') &&
                event.message.toLowerCase().includes(operation.toLowerCase()),
            )
        : undefined;
      const tx =
        typeof found?.message === 'string'
          ? /txHash[^0-9a-fA-F]*(0x[0-9a-fA-F]{64})/.exec(found.message)?.[1]
          : undefined;
      if (tx) {
        const call = spawnSync('cast', ['receipt', tx, '--json'], {
          cwd: root,
          encoding: 'utf8',
          env: { ...process.env, ETH_RPC_URL: rpc },
          maxBuffer: 4 * 1024 * 1024,
        });
        requireValue(!call.error && call.status === 0, 'cast receipt failed: ' + String(call.stderr));
        const receipt = record(parseJson(call.stdout, 'L1 receipt'), 'L1 receipt');
        if (receipt.status === '0x1' || receipt.status === 1 || receipt.status === 'success') {
          verifiedTx = tx;
          break;
        }
      }
      await sleep(10_000);
    }
    requireValue(verifiedTx, 'no successful L1 receipt found for operation ' + operation);
    console.error('Verified operation ' + operation + ' in L1 transaction ' + verifiedTx);
  }
  console.error('Relayer ' + ctx.config.relayer_id + ' passed ' + mode + ' readiness checks (cursor age ' + age + 's)');
  return portals;
}
