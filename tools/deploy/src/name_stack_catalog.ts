import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { catalogPath, fetchCatalogBytes, fetchCatalogJson, parseCatalogRef,
  sha256, type CatalogRef } from './catalog.js';
import { verifyCheckpointedL2Token } from './check_checkpointed_l2_token.js';
import { parseCoreReceipt, type CoreReceipt } from './core_receipt.js';
import { parseHostRelease, requireHostCore, type HostRelease } from './host_release.js';
import { deploymentAztecNode } from './lib/aztec_node.js';
import { address, bytes32, castUint, cleanCommit, parseJson, record, requireValue,
  root, run, stringField } from './lib/commands.js';

const decimal = /^(0|[1-9][0-9]*)$/;
const label = /^[a-z][a-z0-9-]*[a-z0-9]$/;
const zeroAddress = `0x${'0'.repeat(40)}`;
const unitId = /^[a-z][a-z0-9-]{0,12}[a-z0-9]$/;

export type ContractChoices = {
  owner: string; domainOwner: string; initialBeneficiary: string;
  depositFee: string; registrationMin: string; registrationFee: string;
  registrationDepositFee: string;
};

const contractProfileFields: (keyof ContractChoices)[] = [
  'owner', 'domainOwner', 'initialBeneficiary', 'depositFee', 'registrationMin',
  'registrationFee', 'registrationDepositFee',
];

export type ContractProfile = {
  choices: ContractChoices;
  sha256: string;
};

export function readContractProfile(environment: string, id: string):
  ContractProfile {
  requireValue(label.test(environment) && unitId.test(id), 'invalid name stack profile identity');
  const file = path.join(root, 'etherplan/profiles/name-stack', environment, `${id}.ethpvars`);
  requireValue(existsSync(file), `missing checked-in Etherplan profile: ${file}`);
  const bytes = readFileSync(file);
  return { choices: parseContractProfileText(bytes.toString('utf8')), sha256: sha256(bytes) };
}

export function parseContractProfileText(source: string): ContractChoices {
  const values: Record<string, string> = {};
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^([a-zA-Z][a-zA-Z0-9_]*)\s*=\s*("(?:[^"\\]|\\.)*")$/.exec(trimmed);
    requireValue(match, `invalid Etherplan profile assignment on line ${index + 1}`);
    const key = match[1]!;
    requireValue(contractProfileFields.includes(key as keyof ContractChoices),
      `unexpected Etherplan profile field: ${key}`);
    requireValue(!(key in values), `duplicate Etherplan profile field: ${key}`);
    const value: unknown = JSON.parse(match[2]!);
    requireValue(typeof value === 'string', `Etherplan profile ${key} must be a string`);
    values[key] = value;
  }
  requireValue(Object.keys(values).length === contractProfileFields.length,
    'Etherplan profile is missing contract choices');
  return parseContractChoices(values);
}

function digestFile(file: string): string {
  return sha256(readFileSync(path.join(root, file)));
}

function parseRef(value: unknown, environment: string, prefix: string): CatalogRef {
  return parseCatalogRef(value, environment, prefix);
}

function sameRef(a: CatalogRef, b: CatalogRef): boolean {
  return a.path === b.path && a.sha256 === b.sha256;
}

export function resolverPins(): { circuitSha256: string; vkSha256: string; verifierSha256: string } {
  return {
    circuitSha256: digestFile('noir-projects/resolver_circuit/pinned/resolver_circuit.json'),
    vkSha256: digestFile('noir-projects/resolver_circuit/pinned/vk'),
    verifierSha256: digestFile('l1-contracts/src/pinned/PinnedResolverVerifier.sol'),
  };
}

export function immutableAnchors(host: CatalogRef, operations: CatalogRef,
  sourceCommit: string, contracts: ContractChoices): string {
  return sha256(Buffer.from(JSON.stringify({ host, operations, sourceCommit,
    contracts, resolverPin: resolverPins() })));
}

function positive(value: unknown, name: string): string {
  const text = stringField(value, name, decimal);
  requireValue(BigInt(text) > 0n, `${name} must be positive`);
  return text;
}

export function parseContractChoices(value: unknown): ContractChoices {
  const c = record(value, 'contract choices');
  const contracts = {
    owner: stringField(c.owner, 'name owner', address),
    domainOwner: stringField(c.domainOwner, 'domain owner', address),
    initialBeneficiary: stringField(c.initialBeneficiary, 'initial beneficiary', address),
    depositFee: stringField(c.depositFee, 'deposit fee', decimal),
    registrationMin: positive(c.registrationMin, 'registration minimum'),
    registrationFee: positive(c.registrationFee, 'registration fee'),
    registrationDepositFee: stringField(c.registrationDepositFee, 'registration deposit fee', decimal),
  };
  requireValue([contracts.owner, contracts.domainOwner, contracts.initialBeneficiary].every(a =>
    a.toLowerCase() !== zeroAddress), 'name stack owner addresses must be nonzero');
  requireValue(BigInt(contracts.registrationFee) >= BigInt(contracts.registrationDepositFee),
    'registration fee cannot be below SIPA fee');
  return contracts;
}

export type ResolvedNameStack = {
  hostRef: CatalogRef; operationsRef: CatalogRef; host: HostRelease; core: CoreReceipt;
  coreRef: CatalogRef; target: Record<string, unknown>; operations: Record<string, unknown>;
};

export function resolveNameStack(hostRef: CatalogRef, operationsRef: CatalogRef, environment: string, id: string,
  fetch: (ref: CatalogRef) => unknown): ResolvedNameStack {
  requireValue(unitId.test(id) && environment.length + id.length <= 17,
    'invalid name stack namespace');
  const host = parseHostRelease(fetch(hostRef), environment);
  requireValue(hostRef.path === catalogPath(environment,
    `deployments/host/${host.hostReleaseId}/${hostRef.sha256}.json`), 'invalid host release path');
  const coreRef = host.core;
  const core = parseCoreReceipt(fetch(coreRef));
  requireValue(core.schemaVersion === 3 && core.target, 'name stack requires a core receipt with target reference');
  requireValue(coreRef.path === catalogPath(environment,
    `deployments/bridge/${core.bridgeId}/${coreRef.sha256}.json`), 'invalid core receipt path');
  requireHostCore(host, core as unknown as Record<string, unknown>, coreRef);
  const target = record(fetch(core.target), 'remote target');
  requireValue(core.target.sha256 === core.targetSha256 &&
    core.target.path === catalogPath(environment,
      `deployments/targets/${core.bridgeId}/${core.target.sha256}.json`),
  'core target reference differs from bridge');
  requireValue(target.environment === environment && `brg-${environment}-${target.id}` === core.bridgeId &&
    target.chainId === core.l1ChainId && String(target.genesisHash).toLowerCase() === core.l1GenesisHash.toLowerCase() &&
    target.rollupVersion === core.rollupVersion && String(target.rollup).toLowerCase() === core.rollup.toLowerCase(),
  'target identity differs from core receipt');
  const operations = record(fetch(operationsRef), 'operations receipt');
  requireValue(operations.schemaVersion === 1 && operations.stage === 'verified' &&
    operations.environment === environment && operations.bridgeId === core.bridgeId &&
    operations.l1ChainId === core.l1ChainId &&
    String(operations.l1GenesisHash).toLowerCase() === core.l1GenesisHash.toLowerCase() &&
    String(operations.rollup).toLowerCase() === core.rollup.toLowerCase() &&
    sameRef(parseRef(operations.target, environment, 'deployments/targets/'), core.target),
  'operations pair belongs to another target');
  const operationsId = stringField(operations.operationsId, 'operations ID', label);
  requireValue(operationsRef.path === catalogPath(environment,
    `deployments/operations/${operationsId}/${operationsRef.sha256}.json`), 'invalid operations path');
  const executor = record(operations.executor, 'executor');
  const broadcaster = record(operations.broadcaster, 'broadcaster');
  stringField(executor.address, 'executor address', address);
  stringField(executor.codeHash, 'executor code hash', bytes32);
  stringField(broadcaster.address, 'broadcaster address', bytes32);
  stringField(broadcaster.classId, 'broadcaster class ID', bytes32);
  requireValue(broadcaster.verifiedAt === 'checkpointed', 'Broadcaster is not checkpointed');
  parseRef(broadcaster.artifact, environment, 'artifacts/contracts/l2-broadcaster/');
  return { hostRef, operationsRef, host, core, coreRef, target, operations };
}

function cast(rpc: string, contract: string, signature: string, args: string[] = []): string {
  return run('cast', ['call', contract, signature, ...args, '--rpc-url', rpc]).stdout.trim();
}

function equalHex(actual: string, expected: unknown, name: string): void {
  requireValue(actual.toLowerCase() === String(expected).toLowerCase(), `${name} differs from pinned inputs`);
}

function equalNumber(actual: string, expected: unknown, name: string): void {
  requireValue(castUint(actual) === BigInt(String(expected)), `${name} differs from pinned inputs`);
}

export async function liveNamePreflight(resolved: ResolvedNameStack,
  fees: ContractChoices): Promise<Record<string, unknown>> {
  const { core, host, target, operations } = resolved;
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const aztecUrl = stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL');
  requireValue(rpc.length > 0 && aztecUrl.length > 0, 'L1 and Aztec RPCs are required');
  equalNumber(run('cast', ['chain-id', '--rpc-url', rpc]).stdout.trim(), core.l1ChainId, 'L1 chain ID');
  equalHex(run('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpc]).stdout.trim(),
    core.l1GenesisHash, 'L1 genesis');
  const portal = core.portal;
  equalHex(run('cast', ['codehash', portal, '--rpc-url', rpc]).stdout.trim(),
    core.portalDeployment?.codeHash, 'Portal code hash');
  for (const [signature, expected, name] of [
    ['UNDERLYING()(address)', target.underlyingAddress, 'Portal underlying'],
    ['REGISTRY()(address)', target.registryAddress, 'Portal Registry'],
    ['ROLLUP()(address)', target.rollup, 'Portal Rollup'],
    ['INBOX()(address)', target.inbox, 'Portal Inbox'],
    ['OUTBOX()(address)', target.outbox, 'Portal Outbox'],
    ['$l2Portal()(bytes32)', core.token, 'Portal L2 token'],
  ] as [string, unknown, string][]) equalHex(cast(rpc, portal, signature), expected, name);
  equalNumber(cast(rpc, portal, 'ROLLUP_VERSION()(uint256)'), core.rollupVersion, 'Portal rollup version');
  equalNumber(cast(rpc, portal, 'FPC_FUNDING_CUT()(uint256)'), target.fpcFundingCut, 'Portal funding cut');
  requireValue(cast(rpc, portal, '$initialized()(bool)') === 'true', 'Portal is not initialized');
  equalHex(run('cast', ['codehash', String(target.underlyingAddress), '--rpc-url', rpc]).stdout.trim(),
    target.underlyingCodeHash, 'underlying code hash');
  equalHex(run('cast', ['codehash', String(target.registryAddress), '--rpc-url', rpc]).stdout.trim(),
    target.registryCodeHash, 'Aztec Registry code hash');
  equalHex(cast(rpc, String(target.registryAddress), 'getRollup(uint256)(address)', [core.rollupVersion]),
    core.rollup, 'Registry rollup');
  equalHex(cast(rpc, core.rollup, 'getInbox()(address)'), target.inbox, 'Rollup Inbox');
  equalHex(cast(rpc, core.rollup, 'getOutbox()(address)'), target.outbox, 'Rollup Outbox');
  const pcr0 = stringField(host.measurements.PCR0, 'host PCR0', /^[a-fA-F0-9]{96}$/);
  const pcr0Hash = run('cast', ['keccak', `0x${pcr0}`]).stdout.trim();
  requireValue(pcr0Hash !== '0xc980e59163ce244bb4bb6211f48c7b46f88a4f40943e84eb99bdc41e129bd293',
    'debug PCR0 cannot be used');
  requireValue(cast(rpc, portal, '$approvedTeePcr0(bytes32)(bool)', [pcr0Hash]) === 'true',
    'selected host PCR0 is not approved');
  const portalOwner = stringField(cast(rpc, portal, 'owner()(address)'), 'Portal owner', address);
  const executor = record(operations.executor, 'executor');
  equalHex(run('cast', ['codehash', String(executor.address), '--rpc-url', rpc]).stdout.trim(),
    executor.codeHash, 'OperationExecutor code hash');
  const node = deploymentAztecNode(aztecUrl);
  await verifyCheckpointedL2Token(node, core.token, portal, String(core.l1ChainId), core.rollup);
  const broadcaster = record(operations.broadcaster, 'broadcaster');
  const l2 = await node.getContract(AztecAddress.fromStringUnsafe(String(broadcaster.address)), 'checkpointed');
  requireValue(l2 && l2.address.toString().toLowerCase() === String(broadcaster.address).toLowerCase() &&
    l2.currentContractClassId.toString().toLowerCase() === String(broadcaster.classId).toLowerCase(),
  'Broadcaster differs from intended Aztec network');
  requireValue(BigInt(fees.registrationMin) - BigInt(fees.registrationFee) > BigInt(String(target.fpcFundingCut)),
    'registration minimum cannot fund Portal after fees');
  requireValue(BigInt(fees.registrationMin) < BigInt(String(target.globalLimit)),
    'registration minimum exceeds Portal global limit');
  const capSource = readFileSync(path.join(root, 'l1-contracts/src/generated/OxideConstants.gen.sol'), 'utf8');
  const cap = /TX_AMOUNT_CAP\s*=\s*(0x[a-fA-F0-9]+|[0-9]+)/.exec(capSource)?.[1];
  requireValue(cap && BigInt(fees.registrationMin) <= BigInt(cap),
    'registration minimum exceeds Portal transaction amount cap');
  return { portalOwner, pcr0Hash, chainId: core.l1ChainId, genesisHash: core.l1GenesisHash,
    token: core.token, broadcaster: broadcaster.address };
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function vars(value: Record<string, unknown>): string {
  return Object.entries(value).map(([name, field]) => `${name} = ${JSON.stringify(field)}`).join('\n') + '\n';
}

export async function prepareNameStack(args: string[]): Promise<void> {
  const [hostFile, operationsFile, bucket, environment, id, directory, ...extra] = args;
  requireValue(hostFile && operationsFile && bucket && environment && id && directory &&
    extra.length === 0,
  'usage: prepare_name_stack HOST_REF OPERATIONS_REF BUCKET ENVIRONMENT NAMESTACK_ID OUTPUT_DIR');
  const profile = readContractProfile(environment, id);
  const hostRef = parseCatalogRef(parseJson(readFileSync(hostFile), 'host reference'), environment,
    'deployments/host/');
  const operationsRef = parseCatalogRef(parseJson(readFileSync(operationsFile), 'operations reference'),
    environment, 'deployments/operations/');
  const resolved = resolveNameStack(hostRef, operationsRef, environment, id,
    ref => fetchCatalogJson(bucket, ref));
  const choices = profile.choices;
  const region = stringField(process.env.AWS_REGION, 'AWS_REGION');
  const azs = parseJson(stringField(process.env.RESOLVER_AVAILABILITY_ZONES,
    'RESOLVER_AVAILABILITY_ZONES'), 'availability zones');
  requireValue(Array.isArray(azs) && azs.length === 2 && azs.every(a => typeof a === 'string'),
    'two resolver availability zones are required');
  const foundation = {
    aws_region: region,
    vpc_cidr: stringField(process.env.RESOLVER_VPC_CIDR, 'RESOLVER_VPC_CIDR'),
    availability_zones: azs,
    db_engine_version: stringField(process.env.RESOLVER_DB_ENGINE_VERSION,
      'RESOLVER_DB_ENGINE_VERSION'),
    valkey_engine_version: stringField(process.env.RESOLVER_VALKEY_ENGINE_VERSION,
      'RESOLVER_VALKEY_ENGINE_VERSION'),
  };
  const scanFloor = Number(stringField(process.env.RESOLVER_WATCHER_SCAN_FLOOR_BLOCK,
    'RESOLVER_WATCHER_SCAN_FLOOR_BLOCK', decimal));
  requireValue(Number.isSafeInteger(scanFloor), 'invalid watcher scan floor');
  const runtime = {
    aws_region: region,
    zone_id: stringField(process.env.RESOLVER_ZONE_ID, 'RESOLVER_ZONE_ID'),
    public_domain: stringField(process.env.RESOLVER_PUBLIC_DOMAIN, 'RESOLVER_PUBLIC_DOMAIN'),
    origin_domain: stringField(process.env.RESOLVER_ORIGIN_DOMAIN, 'RESOLVER_ORIGIN_DOMAIN'),
    alarm_topic_arn: stringField(process.env.RESOLVER_ALARM_TOPIC_ARN, 'RESOLVER_ALARM_TOPIC_ARN'),
    sdn_url: stringField(process.env.RESOLVER_SDN_URL, 'RESOLVER_SDN_URL'),
    deposit_token_addresses: [String(resolved.target.underlyingAddress)],
    watcher_scan_floor_block: scanFloor,
    // bootstrap_resolver_db.sh migrates this schema; keep it equal to the runtime root's default.
    db_schema: 'resolver',
  };
  const sourceCommit = cleanCommit();
  const anchorsSha256 = immutableAnchors(hostRef, operationsRef, sourceCommit, choices);
  const { readNameStackCurrent } = await import('./name_stack_receipt.js');
  const current = readNameStackCurrent(bucket, environment, id);
  requireValue(!current || current.receipt.anchorsSha256 === anchorsSha256,
    'name stack immutable anchors differ from current verified deployment');
  const broadcaster = record(resolved.operations.broadcaster, 'broadcaster');
  fetchCatalogBytes(bucket, parseCatalogRef(broadcaster.artifact, environment,
    'artifacts/contracts/l2-broadcaster/'));
  const observed = await liveNamePreflight(resolved, choices);
  const { core, target, operations } = resolved;
  const c = choices;
  const common = { chainId: core.l1ChainId, underlyingAddress: target.underlyingAddress,
    underlyingCodeHash: target.underlyingCodeHash, portalAddress: core.portal,
    portalCodeHash: core.portalDeployment!.codeHash, rollupVersion: core.rollupVersion };
  mkdirSync(directory, { recursive: true });
  writeJson(path.join(directory, 'selection.json'), {
    host: hostRef, core: resolved.coreRef, target: core.target,
    operations: operationsRef, sourceCommit, contractChoices: choices,
    contractProfileSha256: profile.sha256,
    resolverPin: resolverPins(), anchorsSha256, observed,
  });
  writeJson(path.join(directory, 'operations.json'), operations);
  writeJson(path.join(directory, 'foundation.tfvars.json'), foundation);
  writeJson(path.join(directory, 'runtime.tfvars.json'), runtime);
  writeFileSync(path.join(directory, 'stealth.ethpvars'), vars({ ...common,
    owner: c.owner, depositFee: c.depositFee }), { mode: 0o600 });
  writeFileSync(path.join(directory, 'registration.ethpvars'), vars({ ...common,
    aztecRegistryAddress: target.registryAddress,
    aztecRegistryCodeHash: target.registryCodeHash, owner: c.owner,
    domainOwner: c.domainOwner, initialBeneficiary: c.initialBeneficiary,
    registrationMin: c.registrationMin, registrationFee: c.registrationFee,
    registrationDepositFee: c.registrationDepositFee }), { mode: 0o600 });
  writeFileSync(path.join(directory, 'resolver.ethpvars'), vars({ chainId: core.l1ChainId,
    owner: c.owner }), { mode: 0o600 });
  console.log(JSON.stringify({ host: hostRef, core: resolved.coreRef, operations: operationsRef,
    workspace: `${environment}__${id}`, observed }, null, 2));
}
