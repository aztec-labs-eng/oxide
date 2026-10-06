import { Buffer32 } from '@aztec/foundation/buffer';
import { Secp256k1Signer } from '@aztec/foundation/crypto/secp256k1-signer';

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { type BridgeReceipt, readBridge } from '../bridge/bridge_receipt.js';
import { environmentToken, parseSeed } from '../bridge/parse_bridge_seed.js';
import { type ChannelReceipt, channelUnit } from '../channel/channel_record.js';
import {
  address,
  bytes32,
  cleanCommit,
  parseJson,
  record,
  requireValue,
  root,
  run,
  stringField,
} from '../lib/commands.js';
import { deployEnvironment, environmentName, requireSameL2 } from '../lib/environment.js';
import { aztecNodeUrlParameter } from '../lib/l2.js';
import { type CatalogRef, catalogPrefix } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Current,
  type Requires,
  type Store,
  type UnitRecord,
  type UnitSpec,
  dependency,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  requireAnchor,
  requireDependency,
  requireSatisfied,
  s3Store,
  sameRef,
} from '../lib/unit_record.js';
import { type FleetReceipt, fleetUnit } from '../tee/fleet_record.js';
import { parseHostRelease, requireHostBridge } from '../tee/host_release.js';

type Json = Record<string, unknown>;
type Receipts = { bridge: CatalogRef; channel: CatalogRef; fleet: CatalogRef };
type Config = Json & {
  environment: string;
  relayer_id: string;
  aws_region: string;
  state_bucket: string;
  catalog_bucket: string;
  catalog_prefix: string;
  aztec_node_url_parameter: string;
  catalog_kms_key_arn: string;
  portal_address: string;
  receipts: Receipts;
  deployment_env_manifest_url?: string;
};
type Context = { config: Config; configFile: string; out: string };

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const instancePattern = /^i-[a-f0-9]+$/;
const stateScript = path.join(root, 'deployer/bash/relayer/relayer_state.sh');
const secretEnvironment: Record<string, string> = {
  'l1-rpc-url': 'RELAYER_L1_RPC_URL',
  'aztec-node-api-key': 'RELAYER_AZTEC_NODE_API_KEY',
  'l1-private-key': 'RELAYER_L1_PRIVATE_KEY',
};

function field(value: unknown, name: string, pattern?: RegExp): string {
  return stringField(value, name, pattern);
}

function configAt(file: string): Config {
  const data = record(parseJson(readFileSync(file), 'relayer deployment config'), 'relayer deployment config');
  const environment = field(data.environment, 'environment', environmentName);
  const relayer_id = parseUnitId('relayer', data.relayer_id);
  const aws_region = field(data.aws_region, 'AWS region', /^[a-z]{2}-[a-z]+-[0-9]$/);
  const state_bucket = field(data.state_bucket, 'state bucket', /^[a-z0-9][a-z0-9.-]{2,62}$/);
  const catalog_bucket = field(data.catalog_bucket, 'catalog bucket', /^[a-z0-9][a-z0-9.-]{2,62}$/);
  const catalog_prefix = field(data.catalog_prefix, 'catalog prefix', /^[A-Za-z0-9/._-]+\/$/);
  const aztec_node_url_parameter = field(data.aztec_node_url_parameter, 'Aztec node URL parameter', /^\/[A-Za-z0-9/._-]+$/);
  const catalog_kms_key_arn = field(data.catalog_kms_key_arn, 'catalog KMS key', /^arn:aws:kms:/);
  const portal_address = field(data.portal_address, 'Portal', address).toLowerCase();
  const receipts = parseReceipts(data.receipts, environment);
  const deployment_env_manifest_url =
    data.deployment_env_manifest_url === undefined ? undefined : manifestUrl(data.deployment_env_manifest_url);
  requireValue(
    !process.env.TARGET_ENVIRONMENT || process.env.TARGET_ENVIRONMENT === environment,
    'workflow environment differs from config',
  );
  requireValue(
    !process.env.RELAYER_ID || process.env.RELAYER_ID === relayer_id,
    'workflow relayer ID differs from config',
  );
  requireValue(!process.env.AWS_REGION || process.env.AWS_REGION === aws_region, 'AWS region differs from config');
  return {
    ...data,
    environment,
    relayer_id,
    aws_region,
    state_bucket,
    catalog_bucket,
    catalog_prefix,
    aztec_node_url_parameter,
    catalog_kms_key_arn,
    portal_address,
    receipts,
    ...(deployment_env_manifest_url ? { deployment_env_manifest_url } : {}),
  };
}

function manifestUrl(value: unknown): string {
  const text = field(value, 'manifest URL');
  const url = new URL(text);
  requireValue(
    url.protocol === 'https:' && !url.username && !url.password && !text.includes('@'),
    'manifest URL must be credential-free HTTPS',
  );
  return text;
}

function parseReceipts(value: unknown, environment: string): Receipts {
  const refs = record(value, 'receipt references');
  return {
    bridge: parseRevisionRef(refs.bridge, environment, 'bridge').ref,
    channel: parseRevisionRef(refs.channel, environment, 'channel').ref,
    fleet: parseRevisionRef(refs.fleet, environment, 'fleet').ref,
  };
}

function sameReceipts(a: Receipts, b: Receipts): boolean {
  return (['bridge', 'channel', 'fleet'] as const).every(name => sameRef(a[name], b[name]));
}

// The receipt references a relayer record names in its dependencies.
function recordedReceipts(relayer: RelayerReceipt): Receipts {
  return {
    bridge: relayer.requires.bridge!.ref,
    channel: relayer.requires.channel!.ref,
    fleet: relayer.requires.fleet!.ref,
  };
}

export type RelayerReceipt = UnitRecord<Json>;

// A relayer runs on its bridge's current bridge revision, takes its enclave URL from a fleet, and watches one
// channel's Broadcaster. Its L2 cursor follows that Broadcaster, so the channel is part of its anchor. The bridge is
// not: its state is kept per Portal, so moving to a new bridge is a new revision of the same relayer.
export const relayerUnit: UnitSpec<Json> = {
  kind: 'relayer',
  stages: ['deployed', 'verified'],
  anchoredBy: ['channel'],
  fixed: () => ({}),
  facts: ({ sourceCommit: _commit, checkedAt: _checked, readiness: _readiness, ...facts }) => facts,
  parseBody: (r, { id, environment, stage, requires }) => {
    requireDependency(requires, 'bridge', 'bridge', 'exact');
    requireDependency(requires, 'fleet', 'fleet', 'identity');
    requireDependency(requires, 'channel', 'channel', 'identity');
    record(r.image, 'relayer image');
    record(r.foundation, 'relayer foundation outputs');
    record(r.runtime, 'relayer runtime outputs');
    if (stage === 'verified') {
      requireValue(
        parseRevisionRef(r.deployed, environment, 'relayer', 'deployed relayer').id === id,
        "verified relayer names another relayer's deployment",
      );
      field(r.signerAddress, 'relayer signer address', address);
      requireValue(
        record(r.readiness, 'relayer readiness').submission === true,
        'verified relayer has not passed its submission check',
      );
    }
    return r;
  },
};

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

function aws(config: { aws_region: string }, args: string[]): Json {
  const result = run('aws', [...args, '--region', config.aws_region, '--output', 'json', '--no-cli-pager'], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return record(parseJson(result.stdout, 'AWS ' + args[0] + ' response'), 'AWS response');
}

function state(ctx: Context, mode: 'check' | 'foundation' | 'runtime' | 'both'): void {
  run('bash', [stateScript, ctx.configFile, ctx.out, mode], { toStderr: true });
}

function outputs(ctx: Context, kind: 'foundation' | 'runtime'): Json {
  return record(
    parseJson(readFileSync(path.join(ctx.out, kind + '-outputs.json')), kind + ' outputs'),
    kind + ' outputs',
  );
}

function outputValue(data: Json, name: string): unknown {
  return record(data[name], name + ' output').value;
}

function secretValue(name: string): string {
  const environment = secretEnvironment[name]!;
  const supplied = process.env[environment];
  const file = process.env[environment + '_FILE'];
  requireValue(!supplied || !file, 'set only ' + environment + ' or ' + environment + '_FILE');
  if (supplied) return supplied;
  if (file) return field(readFileSync(path.resolve(file), 'utf8'), environment + '_FILE value');
  return '';
}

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

async function ssm(config: { aws_region: string }, instance: string, commands: string[]): Promise<void> {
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
    if (result.Status === 'Success') return;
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

type Resolved = { bridge: BridgeReceipt; channel: ChannelReceipt; fleet: FleetReceipt; requires: Requires };

// Fetches the three receipts by hash and requires that they describe one chain, bridge, and fleet. Each record's
// parser checks that it is on the environment's chain; a channel serves every bridge on that chain.
function resolveReceipts(store: Store, refs: Receipts): Resolved {
  const bridge = readBridge(store, refs.bridge);
  const fleet = readRecord(store, fleetUnit, refs.fleet);
  // The fleet and its host depend on the bridge by identity; the relayer runs on the revision it was given.
  requireSatisfied(fleet.requires.bridge, refs.bridge, bridge, 'relayer fleet serves another bridge');
  const host = parseHostRelease(store.fetch(fleet.host), store.environment);
  requireHostBridge(host, bridge, refs.bridge);
  field(fleet.outputs.services.router_url, 'fleet router URL', /^https:\/\/[^/@]+$/);
  const channel = readRecord(store, channelUnit, refs.channel);
  requireSameL2(channel, bridge, 'relayer channel is on another L2 than its bridge');
  return {
    bridge,
    channel,
    fleet,
    requires: {
      bridge: dependency('exact', refs.bridge, bridge),
      fleet: dependency('identity', refs.fleet, fleet),
      channel: dependency('identity', refs.channel, channel),
    },
  };
}

function readRelayerCurrent(store: Store, id: string): Current<Json> | undefined {
  return readCurrent(store, relayerUnit, id);
}

// A relayer ID stays on its channel; a new bridge, or a new revision of its bridge, redeploys it in place.
function requireRelayerAnchor(current: Current<Json> | undefined, requires: Requires): void {
  requireAnchor(relayerUnit, current, {}, requires);
}

export function prepareRelayer(args: string[]): void {
  const [configFile, out, bridgeFile, channelFile, fleetFile, ...extra] = args;
  requireValue(
    configFile && out && bridgeFile && channelFile && fleetFile && extra.length === 0,
    'usage: relayer_prepare CONFIG_JSON OUT_DIR BRIDGE_REF CHANNEL_REF FLEET_REF',
  );
  const target = deployEnvironment();
  const environment = target.name;
  const relayerId = field(process.env.RELAYER_ID, 'RELAYER_ID');
  const bucket = field(process.env.RELEASE_BUCKET, 'RELEASE_BUCKET');
  const readRef = (file: string) => parseJson(readFileSync(file), file);
  const refs = parseReceipts(
    { bridge: readRef(bridgeFile), channel: readRef(channelFile), fleet: readRef(fleetFile) },
    environment,
  );
  const store = s3Store(bucket, environment);
  const { bridge, requires } = resolveReceipts(store, refs);
  requireRelayerAnchor(readRelayerCurrent(store, relayerId), requires);
  // The relayer accepts L1 operations that pay out in this token and is paid in it. For a Sky bridge that is
  // DAI, not the Portal's sUSDS: the Sky executor pays tips in DAI, and the OperationExecutor only forwards the
  // payout token it is told about.
  const payoutToken = environmentToken(parseSeed(store.fetch(bridge.seed))).toLowerCase();
  // Lets test relayers execute operations whose fixed payout is below Sepolia gas cost.
  const unprofitable = process.env.RELAYER_ALLOW_UNPROFITABLE || 'false';
  requireValue(unprofitable === 'true' || unprofitable === 'false', 'RELAYER_ALLOW_UNPROFITABLE must be true or false');
  requireValue(
    unprofitable === 'false' || target.allowUnprofitableRelayer,
    `RELAYER_ALLOW_UNPROFITABLE needs allowUnprofitableRelayer in the ${environment} profile`,
  );
  const alarmTopic = process.env.RELAYER_ALARM_TOPIC_ARN;
  const manifest = process.env.RELAYER_DEPLOYMENT_ENV_MANIFEST_URL;
  const file = path.resolve(configFile);
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(path.resolve(out), { recursive: true, mode: 0o700 });
  save(file, {
    environment,
    relayer_id: relayerId,
    aws_region: field(process.env.AWS_REGION, 'AWS_REGION'),
    state_bucket: field(process.env.RELAYER_STATE_BUCKET, 'RELAYER_STATE_BUCKET'),
    catalog_bucket: bucket,
    catalog_prefix: catalogPrefix(environment),
    aztec_node_url_parameter: aztecNodeUrlParameter(environment, bridge.rollupVersion),
    catalog_kms_key_arn: field(process.env.RELEASES_KMS_KEY_ARN, 'RELEASES_KMS_KEY_ARN'),
    portal_address: bridge.portal.toLowerCase(),
    payout_token: payoutToken,
    receipts: refs,
    allow_unprofitable: unprofitable === 'true',
    ...(alarmTopic ? { alarm_topic_arn: alarmTopic } : {}),
    ...(manifest ? { deployment_env_manifest_url: manifestUrl(manifest) } : {}),
  });
  configAt(file);
}

export function writeRelayerCurrentRefs(args: string[]): void {
  const [bucket, environment, id, out, ...extra] = args;
  requireValue(
    bucket && environment && id && out && extra.length === 0,
    'usage: relayer_current_refs BUCKET ENVIRONMENT RELAYER_ID OUT_DIR',
  );
  const current = readRelayerCurrent(s3Store(bucket, environment), id);
  requireValue(current, 'relayer has no current receipt');
  const refs = recordedReceipts(current.record);
  mkdirSync(path.resolve(out), { recursive: true, mode: 0o700 });
  for (const name of ['bridge', 'channel', 'fleet'] as const) {
    save(path.join(out, name + '-ref.json'), refs[name]);
  }
  save(path.join(out, 'current-ref.json'), current.ref);
}

export async function checkRelayerInputs(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_check_inputs CONFIG_JSON OUT_DIR');
  const { config, out } = ctx;
  const versioning = aws(config, ['s3api', 'get-bucket-versioning', '--bucket', config.state_bucket]);
  requireValue(versioning.Status === 'Enabled', 'relayer state bucket must have versioning enabled');
  const encryption = aws(config, ['s3api', 'get-bucket-encryption', '--bucket', config.state_bucket]);
  const rules = record(encryption.ServerSideEncryptionConfiguration, 'bucket encryption').Rules;
  requireValue(Array.isArray(rules) && rules.length > 0, 'relayer state bucket must have default encryption');
  const { bridge, channel } = resolveReceipts(s3Store(config.catalog_bucket, config.environment), config.receipts);
  requireValue(bridge.portal.toLowerCase() === config.portal_address, 'config Portal differs from bridge receipt');
  const executor = channel.executor.address;
  const withdrawalExecutor = field(bridge.plainWithdrawalExecutor, 'withdrawal executor', address);
  const rpc = secretValue('l1-rpc-url');
  requireValue(rpc.length > 0, 'RELAYER_L1_RPC_URL or RELAYER_L1_RPC_URL_FILE is required');
  const env = { ...process.env, ETH_RPC_URL: rpc };
  const cast = (castArgs: string[]): string => {
    const result = spawnSync('cast', castArgs, { cwd: root, env, encoding: 'utf8' });
    requireValue(!result.error && result.status === 0, 'cast ' + castArgs[0] + ' failed: ' + String(result.stderr));
    return result.stdout.trim();
  };
  requireValue(cast(['chain-id']) === String(bridge.l1ChainId), 'L1 RPC chain ID differs from bridge receipt');
  for (const target of [
    config.portal_address,
    executor,
    withdrawalExecutor,
    field(bridge.fpcFunder, 'FPC funder', address),
  ]) {
    requireValue(!['', '0x', '0x0'].includes(cast(['code', target])), 'missing L1 code at ' + target);
  }
  const portalToken = field(cast(['call', config.portal_address, 'UNDERLYING()(address)']), 'Portal token', address);
  const subsidies: Array<[string, string | null, string]> = [
    ['prover', bridge.proverSubsidy, config.portal_address],
    ['withdrawal', bridge.withdrawalSubsidy, withdrawalExecutor],
  ];
  for (const [kind, subsidy, caller] of subsidies) {
    if (subsidy === null) continue;
    requireValue(!['', '0x', '0x0'].includes(cast(['code', subsidy])), `missing ${kind} subsidy code at ${subsidy}`);
    const getter = kind === 'prover' ? 'PORTAL()(address)' : 'EXECUTOR()(address)';
    requireValue(
      cast(['call', subsidy, getter]).toLowerCase() === caller.toLowerCase(),
      `${kind} subsidy is bound to another ${kind === 'prover' ? 'Portal' : 'withdrawal executor'}`,
    );
    // Sky withdrawals use DAI; plain withdrawals use the Portal token. Both executors expose their asset.
    const expectedToken = kind === 'prover'
      ? portalToken
      : field(cast(['call', caller, 'ASSET()(address)']), 'withdrawal executor asset', address);
    requireValue(
      cast(['call', subsidy, 'TOKEN()(address)']).toLowerCase() === expectedToken.toLowerCase(),
      `${kind} subsidy token differs from ${kind === 'prover' ? 'Portal underlying' : 'withdrawal executor asset'}`,
    );
    if (kind === 'withdrawal') {
      const feed = field(cast(['call', subsidy, 'PRICE_FEED()(address)']), 'withdrawal price feed', address);
      requireValue(!['', '0x', '0x0'].includes(cast(['code', feed])), `missing withdrawal price feed code at ${feed}`);
    }
  }
  if (config.deployment_env_manifest_url) {
    const response = await fetch(config.deployment_env_manifest_url, { signal: AbortSignal.timeout(20_000) });
    requireValue(response.ok, 'manifest fetch failed: HTTP ' + response.status);
    const manifest = record(parseJson(await response.text(), 'deployment manifest'), 'deployment manifest');
    requireValue(
      manifest.schemaVersion === '4' && Array.isArray(manifest.deployments),
      'deployment manifest must use schema version 4',
    );
  }
  state(ctx, 'check');
  save(path.join(out, 'relayer-preflight.json'), {
    environment: config.environment,
    relayerId: config.relayer_id,
    portal: config.portal_address,
    receipts: config.receipts,
    deploymentEnvManifestUrl: config.deployment_env_manifest_url ?? null,
    foundationStateKey: 'relayer/' + config.environment + '/' + config.relayer_id + '/foundation/terraform.tfstate',
    runtimeStateKey: 'relayer/' + config.environment + '/' + config.relayer_id + '/runtime/terraform.tfstate',
  });
  console.log('Checked relayer ' + config.relayer_id + ' receipts, L1 contracts, and existing state binding');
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

export function publishRelayerImage(args: string[]): void {
  requireValue(args.length === 1, 'usage: relayer_publish_image OUT_DIR');
  const out = path.resolve(args[0]!);
  const build = record(parseJson(readFileSync(path.join(out, 'relayer-build.json')), 'relayer build'), 'relayer build');
  const foundation = record(
    parseJson(readFileSync(path.join(out, 'foundation-outputs.json')), 'relayer foundation outputs'),
    'relayer foundation outputs',
  );
  const commit = field(build.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  const tagLocal = field(build.tag, 'local tag');
  const imageId = field(build.imageId, 'image ID', digestPattern);
  const configDigest = field(build.configDigest, 'image config digest', digestPattern);
  const localId = field(build.localId, 'local image ID', digestPattern);
  requireValue(imageId === configDigest, 'BuildKit image ID differs from config digest');
  const repositoryUri = field(outputValue(foundation, 'repository_url'), 'repository URI');
  requireValue(tagLocal === 'oxide-relayer:build-' + commit, 'unexpected relayer build tag');
  requireValue(cleanCommit() === commit, 'source commit changed since build');
  requireValue(
    run('docker', ['image', 'inspect', tagLocal, '--format', '{{.Id}}']).stdout.trim() === localId,
    'local image changed since build',
  );
  requireValue(
    run('docker', [
      'image',
      'inspect',
      tagLocal,
      '--format',
      '{{index .Config.Labels "org.opencontainers.image.revision"}}',
    ]).stdout.trim() === commit,
    'image source label differs',
  );
  const match = /^([0-9]{12}\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com)\/([a-zA-Z0-9][a-zA-Z0-9._/-]*)$/.exec(
    repositoryUri,
  );
  requireValue(match, 'invalid ECR repository URI');
  const [, registry, region, repository] = match;
  requireValue(region === outputValue(foundation, 'aws_region'), 'ECR region differs from foundation');
  const config = { aws_region: region } as Config;
  const repos = aws(config, ['ecr', 'describe-repositories', '--repository-names', repository!]).repositories;
  requireValue(Array.isArray(repos) && repos.length === 1, 'ECR repository missing');
  const description = record(repos[0], 'ECR repository');
  requireValue(
    description.repositoryUri === repositoryUri && description.imageTagMutability === 'IMMUTABLE',
    'ECR repository must be immutable and match foundation',
  );
  const tag = commit + '-' + (process.env.GITHUB_RUN_ID ?? 'local') + '-' + (process.env.GITHUB_RUN_ATTEMPT ?? '1');
  const remoteImage = (): Json | undefined => {
    const response = aws(config, [
      'ecr',
      'batch-get-image',
      '--repository-name',
      repository!,
      '--image-ids',
      'imageTag=' + tag,
    ]);
    const images = response.images;
    requireValue(Array.isArray(images) && images.length <= 1, 'ambiguous ECR image response');
    if (images.length === 0) {
      const failures = response.failures;
      requireValue(
        Array.isArray(failures) &&
          failures.length === 1 &&
          record(failures[0], 'ECR failure').failureCode === 'ImageNotFound',
        'ECR lookup failed',
      );
      return undefined;
    }
    return record(images[0], 'ECR image');
  };
  let remote = remoteImage();
  if (!remote) {
    const password = run('aws', ['ecr', 'get-login-password', '--region', region!]).stdout;
    const login = spawnSync('docker', ['login', '--username', 'AWS', '--password-stdin', registry!], {
      input: password,
      encoding: 'utf8',
    });
    requireValue(!login.error && login.status === 0, 'Docker ECR login failed');
    run('docker', ['tag', tagLocal, repositoryUri + ':' + tag]);
    run('docker', ['push', repositoryUri + ':' + tag], { inherit: true });
    remote = remoteImage();
  }
  requireValue(remote, 'published ECR image missing');
  const digest = field(record(remote.imageId, 'ECR image ID').imageDigest, 'ECR image digest', digestPattern);
  const manifest = record(
    parseJson(field(remote.imageManifest, 'ECR image manifest'), 'ECR image manifest'),
    'ECR image manifest',
  );
  const remoteConfigDigest = field(
    record(manifest.config, 'image config').digest,
    'ECR image config digest',
    digestPattern,
  );
  requireValue(remoteConfigDigest === configDigest, 'published image differs from local build');
  save(path.join(out, 'relayer-image.json'), {
    sourceCommit: commit,
    repository: repositoryUri,
    tag,
    digest,
    image: repositoryUri + '@' + digest,
  });
}

export async function startRelayer(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_start CONFIG_JSON OUT_DIR');
  checkSecrets(ctx, false);
  state(ctx, 'runtime');
  const instance = field(outputValue(outputs(ctx, 'runtime'), 'instance_id'), 'instance ID', instancePattern);
  await waitHost(ctx.config, instance);
  // The host reads its release only on service start, so a redeploy onto a running relayer must restart it.
  await ssm(ctx.config, instance, [
    'set -e',
    'mountpoint -q /var/lib/oxide-relayer',
    'systemctl enable oxide-relayer.service',
    'systemctl restart oxide-relayer.service',
    'systemctl is-active --quiet oxide-relayer.service',
  ]);
  console.log('Relayer service started on ' + instance);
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
  portal_address: string;
  cursor_age_alarm_seconds?: unknown;
};

// Requires the relayer host to run the recorded image against the recorded Portal and report fresh health metrics.
// `foundation` and `runtime` are Terraform output values, as a relayer receipt records them.
export async function requireRelayerRunning(
  config: RelayerHost,
  foundation: Json,
  runtime: Json,
  mode: 'sync' | 'submission',
): Promise<{ instance: string; group: string; age: number }> {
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
    'test "$(cat /run/oxide-relayer/portal-address)" = ' + JSON.stringify(config.portal_address),
    'systemctl start oxide-relayer-probe.service',
  ];
  if (mode === 'submission') commands.push('grep -qx DISABLE_EXECUTION=false /run/oxide-relayer/runtime.env');
  await ssm(config, instance, commands);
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
  return { instance, group, age };
}

export async function checkRelayer(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_check CONFIG_JSON OUT_DIR sync|submission', 1);
  const mode = args[2];
  requireValue(mode === 'sync' || mode === 'submission', 'expected sync or submission check');
  state(ctx, 'both');
  const { group, age } = await requireRelayerRunning(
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
}

function outputValues(data: Json): Json {
  return Object.fromEntries(Object.keys(data).map(name => [name, outputValue(data, name)]));
}

// The address the relayer signs L1 transactions with, derived from its seeded key so operators can fund it.
function signerAddress(config: Config, foundation: Json): string {
  const arn = field(record(foundation.secret_arns, 'secret ARNs')['l1-private-key'], 'signer ARN');
  const secret = aws(config, ['secretsmanager', 'get-secret-value', '--secret-id', arn]);
  const key = field(secret.SecretString, 'relayer L1 private key', /^(0x)?[a-fA-F0-9]{64}$/);
  return new Secp256k1Signer(Buffer32.fromString(key.startsWith('0x') ? key : `0x${key}`)).address
    .toString()
    .toLowerCase();
}

function publishRelayerReceipt(
  ctx: Context,
  store: Store,
  receipt: Json & { stage: string; requires: Requires },
  previous: Current<Json> | undefined,
): void {
  const { config, out } = ctx;
  const { ref, record: published } = publishRevision(store, relayerUnit, config.relayer_id, receipt, {
    expected: previous?.ref ?? null,
  });
  save(path.join(out, 'relayer-output.json'), published);
  console.log(JSON.stringify(ref, null, 2));
}

export async function publishDeployedRelayer(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_publish_deployed CONFIG_JSON OUT_DIR');
  const { config, out } = ctx;
  const store = s3Store(config.catalog_bucket, config.environment);
  const { requires } = resolveReceipts(store, config.receipts);
  const previous = readRelayerCurrent(store, config.relayer_id);
  requireRelayerAnchor(previous, requires);
  await checkRelayer([ctx.configFile, out, 'sync']);
  const foundation = outputValues(outputs(ctx, 'foundation'));
  const runtime = outputValues(outputs(ctx, 'runtime'));
  const image = record(parseJson(readFileSync(path.join(out, 'relayer-image.json')), 'relayer image'), 'relayer image');
  const sourceCommit = cleanCommit();
  requireValue(image.sourceCommit === sourceCommit, 'relayer image source differs from checkout');
  requireValue(
    runtime.image_uri === image.image &&
      sameReceipts(parseReceipts(runtime.receipts, config.environment), config.receipts) &&
      runtime.deployment_env_manifest_url === (config.deployment_env_manifest_url ?? ''),
    'relayer runtime differs from published image, receipts, or manifest URL',
  );
  publishRelayerReceipt(
    ctx,
    store,
    {
      stage: 'deployed',
      requires,
      deploymentEnvManifestUrl: config.deployment_env_manifest_url ?? null,
      sourceCommit,
      image,
      foundation,
      runtime,
      submissionEnabled: runtime.submission_enabled === true,
      checkedAt: new Date().toISOString(),
    },
    previous,
  );
}

export async function publishVerifiedRelayer(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_publish_verified CONFIG_JSON OUT_DIR');
  const { config, out } = ctx;
  const store = s3Store(config.catalog_bucket, config.environment);
  const current = readRelayerCurrent(store, config.relayer_id);
  requireValue(current, 'relayer activation requires a deployed relayer receipt');
  const deployedRef =
    current.record.stage === 'deployed'
      ? current.ref
      : parseRevisionRef(current.record.deployed, config.environment, 'relayer').ref;
  const deployed = current.record.stage === 'deployed' ? current.record : readRecord(store, relayerUnit, deployedRef);
  requireValue(
    deployed.stage === 'deployed' &&
      deployed.id === config.relayer_id &&
      sameReceipts(recordedReceipts(deployed), config.receipts),
    'activation receipts differ from the deployed relayer',
  );
  const { requires } = resolveReceipts(store, config.receipts);
  await checkRelayer([ctx.configFile, out, 'submission']);
  const foundation = outputValues(outputs(ctx, 'foundation'));
  const runtime = outputValues(outputs(ctx, 'runtime'));
  const image = record(deployed.image, 'deployed relayer image');
  requireValue(
    runtime.submission_enabled === true &&
      runtime.image_uri === image.image &&
      sameReceipts(parseReceipts(runtime.receipts, config.environment), config.receipts) &&
      runtime.deployment_env_manifest_url === (config.deployment_env_manifest_url ?? '') &&
      String(runtime.payout_token).toLowerCase() === config.payout_token,
    'relayer runtime differs from deployed image, receipts, manifest URL, payout token, or mode',
  );
  publishRelayerReceipt(
    ctx,
    store,
    {
      stage: 'verified',
      requires,
      deployed: deployedRef,
      deploymentEnvManifestUrl: config.deployment_env_manifest_url ?? null,
      sourceCommit: cleanCommit(),
      signerAddress: signerAddress(config, foundation),
      image,
      foundation,
      runtime,
      readiness: { submission: true, checkedAt: new Date().toISOString() },
    },
    current,
  );
}
