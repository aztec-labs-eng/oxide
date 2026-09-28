import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { address, bytes32, cleanCommit, parseJson, record, requireValue, root, run, stringField } from './lib/commands.js';

type Json = Record<string, unknown>;
type Config = Json & {
  environment: string;
  relayer_id: string;
  aws_region: string;
  state_bucket: string;
  portal_address: string;
  deployment_env_manifest_url: string;
  secret_sources: Json;
};
type Context = { config: Config; configFile: string; out: string };

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const instancePattern = /^i-[a-f0-9]+$/;
const stateScript = path.join(root, 'tools/deploy/bash/relayer/relayer_state.sh');
const secretEnvironment: Record<string, string> = {
  'l1-rpc-url': 'RELAYER_L1_RPC_URL',
  'aztec-node-url': 'RELAYER_AZTEC_NODE_URL',
  'aztec-node-api-key': 'RELAYER_AZTEC_NODE_API_KEY',
  'l1-private-key': 'RELAYER_L1_PRIVATE_KEY',
};

function field(value: unknown, name: string, pattern?: RegExp): string {
  return stringField(value, name, pattern);
}

function configAt(file: string): Config {
  const data = record(parseJson(readFileSync(file), 'relayer deployment config'), 'relayer deployment config');
  const environment = field(data.environment, 'environment', /^[a-z][a-z0-9-]{1,15}$/);
  const relayer_id = field(data.relayer_id, 'relayer ID', /^[a-z][a-z0-9-]{1,19}$/);
  const aws_region = field(data.aws_region, 'AWS region', /^[a-z]{2}-[a-z]+-[0-9]$/);
  const state_bucket = field(data.state_bucket, 'state bucket', /^[a-z0-9][a-z0-9.-]{2,62}$/);
  const portal_address = field(data.portal_address, 'Portal', address).toLowerCase();
  const deployment_env_manifest_url = field(data.deployment_env_manifest_url, 'manifest URL');
  const url = new URL(deployment_env_manifest_url);
  requireValue(url.protocol === 'https:' && !url.username && !url.password && !deployment_env_manifest_url.includes('@'),
    'manifest URL must be credential-free HTTPS');
  field(data.vpc_cidr, 'VPC CIDR');
  requireValue(Array.isArray(data.availability_zones) && data.availability_zones.length === 2,
    'two availability zones are required');
  field(data.ami_id, 'AMI ID', /^ami-[a-f0-9]+$/);
  const secret_sources = record(data.secret_sources ?? {}, 'secret_sources');
  for (const [name, value] of Object.entries(secret_sources)) {
    requireValue(name in secretEnvironment, 'unknown secret source: ' + name);
    field(value, 'secret source ' + name);
  }
  requireValue(!process.env.TARGET_ENVIRONMENT || process.env.TARGET_ENVIRONMENT === environment,
    'workflow environment differs from config');
  requireValue(!process.env.RELAYER_ID || process.env.RELAYER_ID === relayer_id,
    'workflow relayer ID differs from config');
  requireValue(!process.env.AWS_REGION || process.env.AWS_REGION === aws_region,
    'AWS region differs from config');
  return { ...data, environment, relayer_id, aws_region, state_bucket, portal_address,
    deployment_env_manifest_url, secret_sources };
}

function context(args: string[], usage: string, extra = 0): Context {
  requireValue(args.length >= 2 && args.length <= 2 + extra, 'usage: ' + usage);
  const configFile = path.resolve(args[0]!);
  const config = configAt(configFile);
  const out = path.resolve(args[1]!);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  return { config, configFile, out };
}

function save(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

function aws(config: Config, args: string[]): Json {
  const result = run('aws', [...args, '--region', config.aws_region, '--output', 'json', '--no-cli-pager'],
    { maxBuffer: 16 * 1024 * 1024 });
  return record(parseJson(result.stdout, 'AWS ' + args[0] + ' response'), 'AWS response');
}

function state(ctx: Context, mode: 'check' | 'foundation' | 'runtime' | 'both'): void {
  run('bash', [stateScript, ctx.configFile, ctx.out, mode], { inherit: true });
}

function outputs(ctx: Context, kind: 'foundation' | 'runtime'): Json {
  return record(parseJson(readFileSync(path.join(ctx.out, kind + '-outputs.json')), kind + ' outputs'), kind + ' outputs');
}

function outputValue(data: Json, name: string): unknown {
  return record(data[name], name + ' output').value;
}

function secretValue(config: Config, name: string): string {
  const environment = secretEnvironment[name]!;
  const supplied = process.env[environment];
  const file = process.env[environment + '_FILE'];
  requireValue(!supplied || !file, 'set only ' + environment + ' or ' + environment + '_FILE');
  if (supplied) return supplied;
  if (file) return field(readFileSync(path.resolve(file), 'utf8'), environment + '_FILE value');

  const source = config.secret_sources[name];
  if (source !== undefined) {
    const result = aws(config, ['secretsmanager', 'get-secret-value', '--secret-id',
      field(source, 'secret source ' + name)]);
    return field(result.SecretString, name + ' source value');
  }
  return '';
}

function requiredSecret(config: Config, arn: string, name: string): void {
  const result = aws(config, ['secretsmanager', 'get-secret-value', '--secret-id', arn]);
  requireValue(typeof result.SecretString === 'string' && result.SecretString.length > 0,
    name + ' is not seeded');
}

function secretArns(ctx: Context): Json {
  state(ctx, 'foundation');
  return record(outputValue(outputs(ctx, 'foundation'), 'secret_arns'), 'secret ARNs');
}

function checkSecrets(ctx: Context, requireSigner: boolean): void {
  const arns = secretArns(ctx);
  for (const name of ['l1-rpc-url', 'aztec-node-url']) {
    requiredSecret(ctx.config, field(arns[name], name + ' ARN'), name);
  }
  if (ctx.config.aztec_api_key_enabled === true) {
    requiredSecret(ctx.config, field(arns['aztec-node-api-key'], 'Aztec key ARN'), 'aztec-node-api-key');
  }
  if (requireSigner) {
    requiredSecret(ctx.config, field(arns['l1-private-key'], 'signer ARN'), 'l1-private-key');
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitHost(config: Config, instance: string): Promise<void> {
  requireValue(instancePattern.test(instance), 'invalid relayer instance ID');
  run('aws', ['ec2', 'wait', 'instance-status-ok', '--instance-ids', instance, '--region', config.aws_region],
    { inherit: true });
  for (let attempt = 0; attempt < 36; attempt++) {
    const data = aws(config, ['ssm', 'describe-instance-information', '--filters',
      'Key=InstanceIds,Values=' + instance]);
    const items = data.InstanceInformationList;
    if (Array.isArray(items) && record(items[0] ?? {}, 'SSM host').PingStatus === 'Online') return;
    await sleep(10_000);
  }
  throw new Error('instance did not register with SSM: ' + instance);
}

async function ssm(config: Config, instance: string, commands: string[]): Promise<void> {
  const sent = aws(config, ['ssm', 'send-command', '--instance-ids', instance,
    '--document-name', 'AWS-RunShellScript', '--timeout-seconds', '600',
    '--parameters', JSON.stringify({ commands })]);
  const commandId = field(record(sent.Command, 'SSM command').CommandId, 'SSM command ID');
  for (let attempt = 0; attempt < 72; attempt++) {
    const invocation = run('aws', ['ssm', 'get-command-invocation', '--command-id', commandId,
      '--instance-id', instance, '--region', config.aws_region, '--output', 'json', '--no-cli-pager'],
      { allowFailure: true });
    if (invocation.status !== 0) {
      requireValue(invocation.stderr.includes('InvocationDoesNotExist'),
        'SSM invocation failed: ' + invocation.stderr.trim());
      await sleep(5_000);
      continue;
    }
    const result = record(parseJson(invocation.stdout, 'SSM invocation'), 'SSM invocation');
    if (result.Status === 'Success') return;
    if (['Failed', 'Cancelled', 'TimedOut', 'DeliveryTimedOut', 'ExecutionTimedOut'].includes(String(result.Status))) {
      throw new Error('SSM command failed: ' + String(result.StandardErrorContent ?? result.Status));
    }
    await sleep(5_000);
  }
  throw new Error('SSM command timed out on ' + instance);
}

function metric(config: Config, instance: string, name: string, statistic: 'Minimum' | 'Maximum',
  start: string): number | undefined {
  const data = aws(config, ['cloudwatch', 'get-metric-statistics', '--namespace', 'Oxide/Relayer',
    '--metric-name', name, '--dimensions', 'Name=Environment,Value=' + config.environment,
    'Name=InstanceId,Value=' + instance, '--start-time', start,
    '--end-time', new Date().toISOString(), '--period', '60', '--statistics', statistic]);
  const points = Array.isArray(data.Datapoints) ? data.Datapoints : [];
  const sorted = points.map(item => record(item, name + ' datapoint'))
    .sort((a, b) => String(a.Timestamp).localeCompare(String(b.Timestamp)));
  const value = sorted.at(-1)?.[statistic];
  return typeof value === 'number' ? value : undefined;
}

export function writeRelayerConfig(args: string[]): void {
  requireValue(args.length === 1, 'usage: relayer_write_config OUTPUT_JSON');
  const raw = field(process.env.RELAYER_DEPLOYMENT_CONFIG, 'RELAYER_DEPLOYMENT_CONFIG');
  const file = path.resolve(args[0]!);
  mkdirSync(path.dirname(file), { recursive: true });
  save(file, parseJson(raw, 'RELAYER_DEPLOYMENT_CONFIG'));
  configAt(file);
}

export async function checkRelayerInputs(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_check_inputs CONFIG_JSON OUT_DIR');
  const { config, out } = ctx;
  const versioning = aws(config, ['s3api', 'get-bucket-versioning', '--bucket', config.state_bucket]);
  requireValue(versioning.Status === 'Enabled', 'relayer state bucket must have versioning enabled');
  const encryption = aws(config, ['s3api', 'get-bucket-encryption', '--bucket', config.state_bucket]);
  const rules = record(encryption.ServerSideEncryptionConfiguration, 'bucket encryption').Rules;
  requireValue(Array.isArray(rules) && rules.length > 0,
    'relayer state bucket must have default encryption');
  const response = await fetch(config.deployment_env_manifest_url, { signal: AbortSignal.timeout(20_000) });
  requireValue(response.ok, 'manifest fetch failed: HTTP ' + response.status);
  const manifest = record(parseJson(await response.text(), 'deployment manifest'), 'deployment manifest');
  save(path.join(out, 'deployment-manifest.json'), manifest);
  requireValue(manifest.schemaVersion === '4' && Array.isArray(manifest.deployments),
    'deployment manifest must use schema version 4');
  const entries = (manifest.deployments as unknown[]).map(item => record(item, 'deployment entry'))
    .filter(item => typeof item.portal === 'string' && item.portal.toLowerCase() === config.portal_address);
  requireValue(entries.length === 1, 'manifest must contain exactly one entry for the Portal');
  const entry = entries[0]!;
  for (const [key, pattern] of [
    ['l2Token', bytes32], ['rollupVersion', /^[0-9]+$/], ['l2Broadcaster', bytes32],
    ['operationExecutor', address], ['plainWithdrawalExecutor', address],
    ['withdrawalSubsidy', address], ['proverSubsidy', address],
  ] as const) field(entry[key], 'manifest ' + key, pattern);
  for (const key of ['enclaveUrl', 'fpcFunder']) {
    requireValue(field(entry[key], 'manifest ' + key).length > 0, 'manifest field is empty: ' + key);
  }
  save(path.join(out, 'manifest-entry.json'), entry);
  const rpc = secretValue(config, 'l1-rpc-url');
  requireValue(rpc.length > 0, 'L1 RPC secret source or RELAYER_L1_RPC_URL is required');
  const env = { ...process.env, ETH_RPC_URL: rpc };
  const cast = (castArgs: string[]): string => {
    const result = spawnSync('cast', castArgs, { cwd: root, env, encoding: 'utf8' });
    requireValue(!result.error && result.status === 0, 'cast ' + castArgs[0] + ' failed: ' + String(result.stderr));
    return result.stdout.trim();
  };
  if (entry.chainId !== undefined) {
    requireValue(cast(['chain-id']) === String(entry.chainId), 'L1 RPC chain ID differs from manifest');
  }
  for (const target of [config.portal_address, field(entry.operationExecutor, 'executor'),
    field(entry.plainWithdrawalExecutor, 'withdrawal executor')]) {
    requireValue(!['', '0x', '0x0'].includes(cast(['code', target])), 'missing L1 code at ' + target);
  }
  const portalToken = field(cast(['call', config.portal_address, 'UNDERLYING()(address)']), 'Portal token', address);
  const zeroAddress = '0x0000000000000000000000000000000000000000';
  const subsidies: Array<[string, string, string]> = [
    ['prover', field(entry.proverSubsidy, 'prover subsidy', address), config.portal_address],
    ['withdrawal', field(entry.withdrawalSubsidy, 'withdrawal subsidy', address),
      field(entry.plainWithdrawalExecutor, 'withdrawal executor', address)],
  ];
  for (const [kind, subsidy, caller] of subsidies) {
    if (subsidy.toLowerCase() === zeroAddress) continue;
    requireValue(!['', '0x', '0x0'].includes(cast(['code', subsidy])), `missing ${kind} subsidy code at ${subsidy}`);
    const getter = kind === 'prover' ? 'PORTAL()(address)' : 'EXECUTOR()(address)';
    requireValue(cast(['call', subsidy, getter]).toLowerCase() === caller.toLowerCase(),
      `${kind} subsidy is bound to another ${kind === 'prover' ? 'Portal' : 'withdrawal executor'}`);
    requireValue(cast(['call', subsidy, 'TOKEN()(address)']).toLowerCase() === portalToken.toLowerCase(),
      `${kind} subsidy token differs from Portal underlying`);
    if (kind === 'withdrawal') {
      const feed = field(cast(['call', subsidy, 'PRICE_FEED()(address)']), 'withdrawal price feed', address);
      requireValue(!['', '0x', '0x0'].includes(cast(['code', feed])),
        `missing withdrawal price feed code at ${feed}`);
    }
  }
  state(ctx, 'check');
  save(path.join(out, 'relayer-preflight.json'), {
    environment: config.environment, relayerId: config.relayer_id, portal: config.portal_address,
    foundationStateKey: 'relayer/' + config.environment + '/' + config.relayer_id + '/foundation/terraform.tfstate',
    runtimeStateKey: 'relayer/' + config.environment + '/' + config.relayer_id + '/runtime/terraform.tfstate',
  });
  console.log('Checked relayer ' + config.relayer_id + ' inputs and existing state binding');
}

export function checkRelayerSecrets(args: string[]): void {
  const ctx = context(args, 'relayer_check_secrets CONFIG_JSON OUT_DIR [require-signer]', 1);
  const flags = args.slice(2);
  requireValue(flags.every(flag => flag === 'require-signer'), 'invalid secret flag');
  checkSecrets(ctx, flags.includes('require-signer'));
  console.log('Required relayer secrets have current, nonempty values');
}

export function publishRelayerImage(args: string[]): void {
  requireValue(args.length === 1, 'usage: relayer_publish_image OUT_DIR');
  const out = path.resolve(args[0]!);
  const build = record(parseJson(readFileSync(path.join(out, 'relayer-build.json')), 'relayer build'), 'relayer build');
  const foundation = record(parseJson(readFileSync(path.join(out, 'foundation-outputs.json')),
    'relayer foundation outputs'), 'relayer foundation outputs');
  const commit = field(build.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  const tagLocal = field(build.tag, 'local tag');
  const imageId = field(build.imageId, 'image ID', digestPattern);
  const repositoryUri = field(outputValue(foundation, 'repository_url'), 'repository URI');
  requireValue(tagLocal === 'oxide-relayer:build-' + commit, 'unexpected relayer build tag');
  requireValue(cleanCommit() === commit, 'source commit changed since build');
  requireValue(run('docker', ['image', 'inspect', tagLocal, '--format', '{{.Id}}']).stdout.trim() === imageId,
    'local image changed since build');
  requireValue(run('docker', ['image', 'inspect', tagLocal, '--format',
    '{{index .Config.Labels "org.opencontainers.image.revision"}}']).stdout.trim() === commit,
    'image source label differs');
  const match = /^([0-9]{12}\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com)\/([a-zA-Z0-9][a-zA-Z0-9._/-]*)$/
    .exec(repositoryUri);
  requireValue(match, 'invalid ECR repository URI');
  const [, registry, region, repository] = match;
  requireValue(region === outputValue(foundation, 'aws_region'), 'ECR region differs from foundation');
  const config = { aws_region: region } as Config;
  const repos = aws(config, ['ecr', 'describe-repositories', '--repository-names', repository!]).repositories;
  requireValue(Array.isArray(repos) && repos.length === 1, 'ECR repository missing');
  const description = record(repos[0], 'ECR repository');
  requireValue(description.repositoryUri === repositoryUri && description.imageTagMutability === 'IMMUTABLE',
    'ECR repository must be immutable and match foundation');
  const tag = commit + '-' + (process.env.GITHUB_RUN_ID ?? 'local') + '-' +
    (process.env.GITHUB_RUN_ATTEMPT ?? '1');
  const remoteImage = (): Json | undefined => {
    const response = aws(config, ['ecr', 'batch-get-image', '--repository-name', repository!,
      '--image-ids', 'imageTag=' + tag]);
    const images = response.images;
    requireValue(Array.isArray(images) && images.length <= 1, 'ambiguous ECR image response');
    if (images.length === 0) {
      const failures = response.failures;
      requireValue(Array.isArray(failures) && failures.length === 1 &&
        record(failures[0], 'ECR failure').failureCode === 'ImageNotFound', 'ECR lookup failed');
      return undefined;
    }
    return record(images[0], 'ECR image');
  };
  let remote = remoteImage();
  if (!remote) {
    const password = run('aws', ['ecr', 'get-login-password', '--region', region!]).stdout;
    const login = spawnSync('docker', ['login', '--username', 'AWS', '--password-stdin', registry!],
      { input: password, encoding: 'utf8' });
    requireValue(!login.error && login.status === 0, 'Docker ECR login failed');
    run('docker', ['tag', tagLocal, repositoryUri + ':' + tag]);
    run('docker', ['push', repositoryUri + ':' + tag], { inherit: true });
    remote = remoteImage();
  }
  requireValue(remote, 'published ECR image missing');
  const digest = field(record(remote.imageId, 'ECR image ID').imageDigest, 'ECR image digest', digestPattern);
  const manifest = record(parseJson(field(remote.imageManifest, 'ECR image manifest'), 'ECR image manifest'),
    'ECR image manifest');
  const configDigest = field(record(manifest.config, 'image config').digest, 'image config digest', digestPattern);
  requireValue(configDigest === imageId, 'published image differs from local build');
  save(path.join(out, 'relayer-image.json'), {
    sourceCommit: commit, repository: repositoryUri, tag, digest, image: repositoryUri + '@' + digest,
  });
}

export async function startRelayer(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_start CONFIG_JSON OUT_DIR');
  checkSecrets(ctx, false);
  state(ctx, 'runtime');
  const instance = field(outputValue(outputs(ctx, 'runtime'), 'instance_id'), 'instance ID', instancePattern);
  await waitHost(ctx.config, instance);
  await ssm(ctx.config, instance, ['set -e', 'mountpoint -q /var/lib/oxide-relayer',
    'systemctl enable --now oxide-relayer.service', 'systemctl is-active --quiet oxide-relayer.service']);
  console.log('Relayer service started on ' + instance);
}

export async function restartRelayer(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_restart CONFIG_JSON OUT_DIR');
  state(ctx, 'runtime');
  const instance = field(outputValue(outputs(ctx, 'runtime'), 'instance_id'), 'instance ID', instancePattern);
  await waitHost(ctx.config, instance);
  await ssm(ctx.config, instance, ['set -e', 'mountpoint -q /var/lib/oxide-relayer',
    'systemctl restart oxide-relayer.service', 'systemctl is-active --quiet oxide-relayer.service']);
  console.log('Relayer service restarted on ' + instance);
}

export async function checkRelayer(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_check CONFIG_JSON OUT_DIR sync|submission', 1);
  const mode = args[2];
  requireValue(mode === 'sync' || mode === 'submission', 'expected sync or submission check');
  state(ctx, 'both');
  const foundation = outputs(ctx, 'foundation');
  const runtime = outputs(ctx, 'runtime');
  const instance = field(outputValue(runtime, 'instance_id'), 'instance ID', instancePattern);
  const image = field(outputValue(runtime, 'image_uri'), 'image URI', /^[A-Za-z0-9./_:@-]+$/);
  const group = field(outputValue(foundation, 'log_group_name'), 'log group');
  if (mode === 'submission') {
    requireValue(outputValue(runtime, 'submission_enabled') === true, 'submission is disabled in runtime state');
  }
  await waitHost(ctx.config, instance);
  const commands = ['set -e', 'mountpoint -q /var/lib/oxide-relayer',
    'systemctl is-active --quiet oxide-relayer.service',
    'test "$(cat /run/oxide-relayer/image-uri)" = ' + JSON.stringify(image),
    'test "$(cat /run/oxide-relayer/portal-address)" = ' + JSON.stringify(ctx.config.portal_address),
    'systemctl start oxide-relayer-probe.service'];
  if (mode === 'submission') commands.push('grep -qx DISABLE_SUBMISSION=false /run/oxide-relayer/runtime.env');
  await ssm(ctx.config, instance, commands);
  const start = new Date(Date.now() - 120_000).toISOString();
  const maxAge = typeof ctx.config.cursor_age_alarm_seconds === 'number' ?
    ctx.config.cursor_age_alarm_seconds : 600;
  let healthy: number | undefined;
  let age: number | undefined;
  for (let attempt = 0; attempt < 24; attempt++) {
    healthy = metric(ctx.config, instance, 'RelayerHealthy', 'Minimum', start);
    age = metric(ctx.config, instance, 'CursorAgeSeconds', 'Maximum', start);
    if (healthy === 1 && age !== undefined && age >= 0 && age < maxAge) break;
    await sleep(10_000);
  }
  requireValue(healthy === 1 && age !== undefined && age >= 0 && age < maxAge,
    'relayer health/cursor metrics are not ready');
  let streams = 0;
  for (let attempt = 0; attempt < 12; attempt++) {
    const logs = aws(ctx.config, ['logs', 'describe-log-streams', '--log-group-name', group]);
    streams = Array.isArray(logs.logStreams) ? logs.logStreams.length : 0;
    if (streams > 0) break;
    await sleep(10_000);
  }
  requireValue(streams > 0, 'relayer has not written a CloudWatch log stream');
  const operation = process.env.RELAYER_EXPECTED_OPERATION_ID;
  if (operation) {
    field(operation, 'operation ID', bytes32);
    const rpc = secretValue(ctx.config, 'l1-rpc-url');
    requireValue(rpc, 'L1 RPC is required to verify operation receipt');
    const startMs = field(readFileSync(path.join(ctx.out, 'submission-start-ms'), 'utf8').trim(),
      'submission start time', /^[0-9]{13}$/);
    let verifiedTx: string | undefined;
    for (let attempt = 0; attempt < 60; attempt++) {
      const events = aws(ctx.config, ['logs', 'filter-log-events', '--log-group-name', group,
        '--filter-pattern', operation, '--start-time', startMs]);
      const found = Array.isArray(events.events) ? events.events.map(event => record(event, 'log event'))
        .find(event => typeof event.message === 'string' &&
          event.message.includes('l1_operation_executed') &&
          event.message.toLowerCase().includes(operation.toLowerCase())) : undefined;
      const tx = typeof found?.message === 'string' ?
        /txHash[^0-9a-fA-F]*(0x[0-9a-fA-F]{64})/.exec(found.message)?.[1] : undefined;
      if (tx) {
        const call = spawnSync('cast', ['receipt', tx, '--json'], {
          cwd: root, encoding: 'utf8', env: { ...process.env, ETH_RPC_URL: rpc },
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
    console.log('Verified operation ' + operation + ' in L1 transaction ' + verifiedTx);
  }
  console.log('Relayer ' + ctx.config.relayer_id + ' passed ' + mode +
    ' readiness checks (cursor age ' + age + 's)');
}
