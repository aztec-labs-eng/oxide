import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { AztecAddress } from '@aztec/aztec.js/addresses';

import { address, bytes32, requireValue, root } from '../lib/commands.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import { deployEnvironment } from '../lib/environment.js';
import { aztecNodeUrlParameter, registryL2 } from '../lib/l2.js';
import { s3Store } from '../lib/unit_record.js';
import { aws, configAt, context, field, save, secretValue, state } from './common.js';
import { deployedRelayer, readRelayerCurrent, requireRelayerAnchor } from './relayer_record.js';
import { addressList, pinnedRelease, readReleases, selectReleases, type Release } from './selection.js';

export async function prepareRelayer(args: string[]): Promise<void> {
  const [configFile, out, majorArg, portalArg, ...extra] = args;
  requireValue(configFile && out && majorArg && !extra.length && (majorArg === 'from-deployed' ? !portalArg : !!portalArg),
    'usage: relayer_prepare CONFIG_JSON OUT_DIR MAJOR_VERSION PORTAL | from-deployed');
  const target = deployEnvironment();
  const environment = target.name;
  const relayerId = field(process.env.RELAYER_ID, 'RELAYER_ID');
  const bucket = field(process.env.RELEASE_BUCKET, 'RELEASE_BUCKET');
  const store = s3Store(bucket, environment);
  let majorVersion = majorArg;
  let portal = portalArg;
  if (majorArg === 'from-deployed') {
    const deployed = deployedRelayer(store, relayerId);
    const expected = process.env.EXPECTED_DEPLOYED_REFERENCE;
    if (expected) {
      const parsed = JSON.parse(expected);
      requireValue(parsed.path === deployed.ref.path && parsed.sha256 === deployed.ref.sha256,
        'deployed relayer reference differs from expected');
    }
    majorVersion = field(deployed.record.majorVersion, 'deployed major version');
    portal = field(deployed.record.portal, 'deployed Portal', address);
  }
  field(majorVersion, 'major version', /^(0|[1-9][0-9]*)$/);
  portal = field(portal, 'Portal', address).toLowerCase();
  const manifest = `https://${target.domain}/v${majorVersion}/${environment}/releases.json`;
  const entries = await readReleases(manifest);
  const pinned = pinnedRelease(entries, portal);
  requireRelayerAnchor(readRelayerCurrent(store, relayerId), target.chain.chainId, pinned.rollupVersion);
  const unprofitable = process.env.RELAYER_ALLOW_UNPROFITABLE || 'false';
  requireValue(unprofitable === 'true' || unprofitable === 'false', 'RELAYER_ALLOW_UNPROFITABLE must be true or false');
  requireValue(unprofitable === 'false' || target.allowUnprofitableRelayer,
    `RELAYER_ALLOW_UNPROFITABLE needs allowUnprofitableRelayer in the ${environment} profile`);
  const payoutTokens = addressList(process.env.RELAYER_PAYOUT_TOKENS, 'RELAYER_PAYOUT_TOKENS');
  const excludePortals = addressList(process.env.RELAYER_EXCLUDE_PORTALS, 'RELAYER_EXCLUDE_PORTALS');
  const policy = {
    ...(payoutTokens ? { payoutTokens } : {}),
    ...(excludePortals ? { excludePortals } : {}),
  };
  const file = path.resolve(configFile);
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(path.resolve(out), { recursive: true, mode: 0o700 });
  save(file, {
    environment,
    relayer_id: relayerId,
    aws_region: field(process.env.AWS_REGION, 'AWS_REGION'),
    state_bucket: field(process.env.RELAYER_STATE_BUCKET, 'RELAYER_STATE_BUCKET'),
    catalog_bucket: bucket,
    aztec_node_url_parameter: aztecNodeUrlParameter(environment, pinned.rollupVersion),
    major_version: majorVersion,
    manifest_url: manifest,
    portal,
    rollup_version: pinned.rollupVersion,
    policy,
    l1_chain_id: target.chain.chainId,
    allow_unprofitable: unprofitable === 'true',
    ...(process.env.RELAYER_ALARM_TOPIC_ARN ? { alarm_topic_arn: process.env.RELAYER_ALARM_TOPIC_ARN } : {}),
  });
  configAt(file);
}

export async function checkRelayerInputs(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_check_inputs CONFIG_JSON OUT_DIR');
  const { config, out } = ctx;
  const target = deployEnvironment(config.environment);
  const versioning = aws(config, ['s3api', 'get-bucket-versioning', '--bucket', config.state_bucket]);
  requireValue(versioning.Status === 'Enabled', 'relayer state bucket must have versioning enabled');
  const encryption = aws(config, ['s3api', 'get-bucket-encryption', '--bucket', config.state_bucket]);
  requireValue(Array.isArray((encryption.ServerSideEncryptionConfiguration as any)?.Rules) &&
    (encryption.ServerSideEncryptionConfiguration as any).Rules.length > 0,
    'relayer state bucket must have default encryption');
  const entries = await readReleases(config.manifest_url);
  const pinned = pinnedRelease(entries, config.portal);
  requireValue(pinned.rollupVersion === config.rollup_version, 'pinned entry changed L2 since prepare');
  const { selected, skipped } = selectReleases(entries, pinned, config.policy);
  for (const { entry, reason } of skipped) console.error(`Not serving deployment ${entry.label}:${entry.portal} (${reason})`);
  const parameter = aws(config, ['ssm', 'get-parameter', '--name', config.aztec_node_url_parameter]);
  const nodeUrl = field((parameter.Parameter as any)?.Value, 'Aztec node URL');
  const info = await deploymentAztecNode(nodeUrl).getNodeInfo();
  requireValue(info.l1ChainId === target.chain.chainId && String(info.rollupVersion) === pinned.rollupVersion,
    `Aztec node reports chain ${info.l1ChainId} rollup version ${info.rollupVersion}, expected chain ${target.chain.chainId} rollup version ${pinned.rollupVersion}`);
  const rpc = secretValue('l1-rpc-url');
  requireValue(rpc, 'RELAYER_L1_RPC_URL or RELAYER_L1_RPC_URL_FILE is required');
  const cast = (args: string[]): string => {
    const result = spawnSync('cast', args, { cwd: root, env: { ...process.env, ETH_RPC_URL: rpc }, encoding: 'utf8' });
    requireValue(!result.error && result.status === 0, `cast ${args[0]} failed: ${String(result.stderr)}`);
    return result.stdout.trim();
  };
  requireValue(cast(['chain-id']) === String(target.chain.chainId), 'L1 RPC chain differs from environment');
  const l2 = registryL2(target.chain.registryAddress, pinned.rollupVersion, rpc);
  requireValue(info.l1ContractAddresses.rollupAddress.toString().toLowerCase() === l2.rollup.toLowerCase(),
    'Aztec node Rollup differs from Registry');
  const code = (at: string) => requireValue(!['', '0x', '0x0'].includes(cast(['code', at])), `missing L1 code at ${at}`);
  const call = (at: string, signature: string) => cast(['call', at, signature]).toLowerCase();
  for (const entry of selected) {
    requireValue(entry.chainId === String(target.chain.chainId), `deployment ${entry.label} is on another L1`);
    await checkEntry(entry, l2.rollup, code, call, nodeUrl);
  }
  const tokens = config.policy.payoutTokens ?? selected.map(entry => entry.token);
  for (const token of new Set(tokens)) {
    code(token);
    requireValue(Number(cast(['call', token, 'decimals()(uint8)'])) === 18, `payout token ${token} must have 18 decimals`);
  }
  state(ctx, 'check');
  save(path.join(out, 'relayer-preflight.json'), {
    environment: config.environment, relayerId: config.relayer_id, manifestUrl: config.manifest_url,
    portal: config.portal, rollupVersion: config.rollup_version, policy: config.policy,
    servedPortals: selected.map(entry => entry.portal),
  });
  console.log(`Checked relayer ${config.relayer_id}: ${selected.length} deployment workers`);
}

async function checkEntry(entry: Release, rollup: string, code: (address: string) => void,
  call: (address: string, signature: string) => string, nodeUrl: string): Promise<void> {
  const portal = entry.portal;
  const executor = field(entry.operationExecutor, 'operation executor', address);
  const withdrawal = field(entry.plainWithdrawalExecutor, 'withdrawal executor', address);
  const funder = field(entry.fpcFunder, 'FPC funder', address);
  const broadcaster = field(entry.l2Broadcaster, 'L2 Broadcaster', bytes32);
  const underlying = field(entry.underlying, 'Portal underlying', address);
  const enclaveUrl = new URL(field(entry.enclaveUrl, 'enclave URL'));
  requireValue(enclaveUrl.protocol === 'https:' && !enclaveUrl.username && !enclaveUrl.password,
    'enclave route must use credential-free HTTPS');
  field(entry.l2Token, 'L2 token', bytes32);
  for (const contract of [portal, executor, withdrawal, funder]) code(contract);
  requireValue(call(portal, 'ROLLUP()(address)') === rollup.toLowerCase(), `Portal ${portal} is on another L2`);
  requireValue(call(withdrawal, 'PORTAL()(address)') === portal, `withdrawal executor serves another Portal: ${portal}`);
  requireValue(call(portal, '$l2Portal()(bytes32)') === String(entry.l2Token).toLowerCase(), `Portal ${portal} names another L2 token`);
  requireValue(call(portal, 'UNDERLYING()(address)') === underlying.toLowerCase(),
    `Portal ${portal} underlying differs from its release`);
  for (const [name, target, expected] of [
    ['prover', entry.proverSubsidy, portal], ['withdrawal', entry.withdrawalSubsidy, withdrawal],
  ] as const) {
    const subsidy = field(target, `${name} subsidy`, address);
    if (/^0x0{40}$/.test(subsidy)) continue;
    code(subsidy);
    requireValue(call(subsidy, name === 'prover' ? 'PORTAL()(address)' : 'EXECUTOR()(address)') === expected,
      `${name} subsidy serves another deployment`);
    const asset = name === 'prover' ? underlying : call(withdrawal, 'ASSET()(address)');
    requireValue(call(subsidy, 'TOKEN()(address)') === asset.toLowerCase(),
      `${name} subsidy token differs from its deployment asset`);
    if (name === 'withdrawal') {
      code(field(call(subsidy, 'PRICE_FEED()(address)'), 'withdrawal price feed', address));
    }
  }
  const node = deploymentAztecNode(nodeUrl);
  requireValue(await node.getContract(AztecAddress.fromStringUnsafe(broadcaster), 'checkpointed'),
    `Broadcaster ${broadcaster} is not checkpointed`);
  // The app owns operation pricing; this preflight ensures the advertised payout asset is priceable.
}
