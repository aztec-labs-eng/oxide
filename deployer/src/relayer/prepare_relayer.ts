import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { environmentToken, parseSeed } from '../bridge/parse_bridge_seed.js';
import { address, parseJson, record, requireValue, root } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { aztecNodeUrlParameter } from '../lib/l2.js';
import { catalogPrefix } from '../lib/s3_catalog_store.js';
import { s3Store } from '../lib/unit_record.js';
import { aws, configAt, context, field, manifestUrl, parseReceipts, save, secretValue, state } from './common.js';
import { readRelayerCurrent, requireRelayerAnchor, resolveReceipts } from './relayer_record.js';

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
