import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { deploymentSeedSha256, parseSeedDocument, seedFile } from '../bridge/parse_bridge_seed.js';
import { cleanCommit, parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { parameterPath } from '../lib/aws_param_helpers.js';
import { fetchCatalogBytes, parseCatalogRef } from '../lib/s3_catalog_store.js';
import { parseRevisionRef, readCurrent, requireAnchor, s3Store } from '../lib/unit_record.js';
import {
  liveNamePreflight,
  nameStackAnchor,
  nameStackUnit,
  readContractSeed,
  resolveNameStack,
  resolverPins,
} from './name_stack_record.js';

const decimal = /^(0|[1-9][0-9]*)$/;

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function vars(value: Record<string, unknown>): string {
  return (
    Object.entries(value)
      .map(([name, field]) => `${name} = ${JSON.stringify(field)}`)
      .join('\n') + '\n'
  );
}

export async function prepareNameStack(args: string[]): Promise<void> {
  const [bridgeFile, channelFile, bucket, environment, id, directory, ...extra] = args;
  requireValue(
    bridgeFile && channelFile && bucket && environment && id && directory && extra.length === 0,
    'usage: prepare_name_stack BRIDGE_REF CHANNEL_REF BUCKET ENVIRONMENT NAMESTACK_ID OUTPUT_DIR',
  );
  const contractSeed = readContractSeed(environment, id);
  const bridgeRef = parseRevisionRef(
    parseJson(readFileSync(bridgeFile), 'bridge reference'),
    environment,
    'bridge',
  ).ref;
  const channelRef = parseRevisionRef(
    parseJson(readFileSync(channelFile), 'channel reference'),
    environment,
    'channel',
  ).ref;
  const store = s3Store(bucket, environment);
  const resolved = resolveNameStack(store, bridgeRef, channelRef, id);
  const choices = contractSeed.choices;
  const region = stringField(process.env.AWS_REGION, 'AWS_REGION');
  const foundation = {
    aws_region: region,
  };
  const scanFloor = Number(
    stringField(process.env.RESOLVER_WATCHER_SCAN_FLOOR_BLOCK, 'RESOLVER_WATCHER_SCAN_FLOOR_BLOCK', decimal),
  );
  requireValue(Number.isSafeInteger(scanFloor), 'invalid watcher scan floor');
  const runtime = {
    aws_region: region,
    aztec_node_url_parameter: parameterPath(environment, undefined, 'AZTEC_NODE_URL'),
    sdn_url_parameter: parameterPath(environment, undefined, 'RESOLVER_SDN_URL'),
    zone_id: stringField(process.env.RESOLVER_ZONE_ID, 'RESOLVER_ZONE_ID'),
    public_domain: stringField(process.env.RESOLVER_PUBLIC_DOMAIN, 'RESOLVER_PUBLIC_DOMAIN'),
    origin_domain: stringField(process.env.RESOLVER_ORIGIN_DOMAIN, 'RESOLVER_ORIGIN_DOMAIN'),
    alarm_topic_arn: stringField(process.env.RESOLVER_ALARM_TOPIC_ARN, 'RESOLVER_ALARM_TOPIC_ARN'),
    deposit_token_addresses: [resolved.seed.underlyingAddress],
    watcher_scan_floor_block: scanFloor,
    // bootstrap_resolver_db.sh migrates this schema; keep it equal to the runtime root's default.
    db_schema: 'resolver',
  };
  const sourceCommit = cleanCommit();
  const anchor = nameStackAnchor(resolved.requires, choices, resolverPins());
  const current = readCurrent(store, nameStackUnit, id);
  // A name stack ID keeps its bridge, channel, choices and pins, before anything deploys.
  requireAnchor(nameStackUnit, current, { contractChoices: choices, resolverPin: resolverPins() }, resolved.requires);
  fetchCatalogBytes(
    bucket,
    parseCatalogRef(resolved.channel.broadcaster.artifact, environment, 'artifacts/contracts/l2-broadcaster/'),
  );
  const observed = await liveNamePreflight(resolved, choices);
  const { bridge, chain, seed, channel } = resolved;
  const c = choices;
  const document = parseSeedDocument(parseJson(readFileSync(seedFile(environment, bridge.id)), 'bridge seed'));
  requireValue(
    deploymentSeedSha256(document) === bridge.seed.sha256,
    'checked-in deployment seed differs from the bridge receipt',
  );
  if (seed.withdrawalSubsidyEnabled) {
    requireValue(
      c.owner.toLowerCase() === seed.subsidyOwner.toLowerCase(),
      'name-stack owner must sign deposit subsidy configuration as the bridge subsidy owner',
    );
  }
  const common = {
    chainId: bridge.l1ChainId,
    underlyingAddress: seed.underlyingAddress,
    underlyingCodeHash: seed.underlyingCodeHash,
    portalAddress: bridge.portal,
    portalCodeHash: bridge.portalDeployment!.codeHash,
    rollupVersion: bridge.rollupVersion,
  };
  mkdirSync(directory, { recursive: true });
  // `previous` tells the contract applies that an existing name stack must plan reuse only.
  writeJson(path.join(directory, 'selection.json'), {
    bridge: bridgeRef,
    channel: channelRef,
    requires: resolved.requires,
    sourceCommit,
    contractChoices: choices,
    seedSha256: contractSeed.sha256,
    resolverPin: resolverPins(),
    anchorSha256: anchor,
    previous: current?.ref ?? null,
    observed,
  });
  writeJson(path.join(directory, 'channel.json'), channel);
  writeJson(path.join(directory, 'foundation.tfvars.json'), foundation);
  writeJson(path.join(directory, 'runtime.tfvars.json'), runtime);
  writeFileSync(
    path.join(directory, 'stealth.ethpvars'),
    vars({
      ...common,
      owner: c.owner,
      depositFee: c.depositFee,
      depositSubsidyEnabled: seed.withdrawalSubsidyEnabled,
      ...(seed.withdrawalSubsidyEnabled
        ? {
            depositPriceFeedAddress: seed.withdrawalPriceFeedAddress,
            depositPriceFeedCodeHash: seed.withdrawalPriceFeedCodeHash,
            depositApproximateMinProfit: document.policies.deposits.approximateMinProfit,
            depositMaxSubsidy: document.policies.deposits.max,
            depositMinFee: document.policies.deposits.minFee,
            depositMinCreditedAmount: document.policies.deposits.minCreditedAmount,
            depositOverheadGas: document.policies.deposits.overheadGas,
          }
        : {}),
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(directory, 'registration.ethpvars'),
    vars({
      ...common,
      aztecRegistryAddress: chain.registryAddress,
      aztecRegistryCodeHash: chain.registryCodeHash,
      owner: c.owner,
      domainOwner: c.domainOwner,
      initialBeneficiary: c.initialBeneficiary,
      registrationMin: c.registrationMin,
      registrationFee: c.registrationFee,
      registrationDepositFee: c.registrationDepositFee,
      metadataUpdateFee: c.metadataUpdateFee,
    }),
    { mode: 0o600 },
  );
  writeFileSync(path.join(directory, 'resolver.ethpvars'), vars({ chainId: bridge.l1ChainId, owner: c.owner }), {
    mode: 0o600,
  });
  console.log(
    JSON.stringify({ bridge: bridgeRef, channel: channelRef, workspace: `${environment}__${id}`, observed }, null, 2),
  );
}
