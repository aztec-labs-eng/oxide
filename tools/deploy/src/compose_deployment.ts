import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { catalogPath, fetchCatalogJson, parseCatalogRef, publishCatalogJson, readCatalogPointer,
  writeCatalogPointer, type CatalogPointer, type CatalogRef } from './catalog.js';
import { verifyCheckpointedL2Token } from './check_checkpointed_l2_token.js';
import { parseCoreReceipt, requireSameBridge, type CoreReceipt, type DeploymentProof } from './core_receipt.js';
import { parseHostRelease, requireHostBridge, type HostRelease } from './host_release.js';
import { deploymentAztecNode } from './lib/aztec_node.js';
import { address, bytes32, castUint, cleanCommit, output, parseJson, record, requireValue, root, run,
  stringField } from './lib/commands.js';
import { deployEnvironment } from './lib/environment.js';
import { requireCurrentNameStack } from './name_stack_receipt.js';
import { requireRelayerRunning } from './relayer.js';

// The deployment composer: see docs/deployment-composition.md.

type Json = Record<string, unknown>;

export const deploymentTypes = ['oxide-bridge', 'oxide-relayed', 'oxide-full'] as const;
export type DeploymentType = typeof deploymentTypes[number];

const zeroAddress = `0x${'0'.repeat(40)}`;
// keccak256 of the all-zero PCR0 that Nitro reports in debug mode.
const debugPcr0Hash = '0xc980e59163ce244bb4bb6211f48c7b46f88a4f40943e84eb99bdc41e129bd293';
const defaultMinRelayerBalanceWei = 50_000_000_000_000_000n;

export type BridgeEntry = {
  deploymentId: string;
  bridgeId: string;
  deploymentType: DeploymentType;
  warnings: string[];
  gitSha: string;
  deployedAt: string;
  updatedAt: string;
  chainId: string;
  token: string;
  portal: string;
  portalOwner: string;
  l2Token: string;
  rollupVersion: string;
  certManager: string;
  nitroValidator: string;
  fpcFunder: string;
  fpcBeneficiary: string;
  fpcBeneficiarySalt: string;
  proverSubsidy: string;
  withdrawalSubsidy: string;
  plainWithdrawalExecutor: string;
  frozenNotesRefundVerifier: string;
  frozenDepositRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  pcr0: string;
  enclaveUrl: string;
};

export type RelayedEntry = BridgeEntry & {
  operationExecutor: string;
  l2Broadcaster: string;
  withdrawalProtocol: 'l1-operation';
  relayerAddress: string;
};

export type FullEntry = RelayedEntry & {
  nameRegistry: string;
  accountMetadataRegistry: string;
  registrationController: string;
  namePortal: string;
  sipaFactory: string;
  depositSIPAImplementation: string;
  registrationSIPAImplementation: string;
  sipaResolver: string;
  resolverProofVerifier: string;
  zkTranscriptLib: string;
  accountFactory: string;
  entryPoint: string;
  paymaster: string;
  resolverGatewayUrl: string;
  ensDomain: string;
  ensNode: string;
  accountServiceUrl: string;
};

export type Entry = BridgeEntry | RelayedEntry | FullEntry;

export type ComposeRequest = {
  deploymentId: string;
  deploymentType: DeploymentType;
  core: CatalogRef;
  fleet: CatalogRef;
  relayer?: CatalogRef;
  nameStack?: CatalogRef;
};

// Catalog reads the composer needs. Tests supply an in-memory catalog.
export type Catalog = {
  fetch(ref: CatalogRef): unknown;
  // The reference that `<prefix>current.json` names, if the pointer exists.
  current(prefix: string): CatalogRef | undefined;
};

export type Records = {
  request: ComposeRequest;
  environment: string;
  core: CoreReceipt;
  target: Json;
  fleetId: string;
  fleet: Json;
  host: HostRelease;
  relayer?: Json;
  operationsRef?: CatalogRef;
  operations?: Json;
  nameStackId?: string;
  nameStack?: Json;
  provisioned?: Json;
};

function sameRef(a: unknown, b: CatalogRef | undefined): boolean {
  const ref = record(a, 'catalog reference');
  return b !== undefined && ref.path === b.path && ref.sha256 === b.sha256;
}

function equalHex(actual: unknown, expected: unknown): boolean {
  return String(actual).toLowerCase() === String(expected).toLowerCase();
}

function rank(type: DeploymentType): number {
  return deploymentTypes.indexOf(type);
}

function unitId(ref: CatalogRef, environment: string, component: string): string {
  const prefix = catalogPath(environment, `deployments/${component}/`);
  requireValue(ref.path.startsWith(prefix), `reference is not a ${component} receipt`);
  const [id, file, ...rest] = ref.path.slice(prefix.length).split('/');
  requireValue(id && file === `${ref.sha256}.json` && rest.length === 0, `invalid ${component} receipt path`);
  return id;
}

export function parseRequest(deploymentId: string, type: string, refs: unknown[],
  environment: string): ComposeRequest {
  requireValue(/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(deploymentId) && deploymentId.startsWith(`dep-${environment}-`),
    `deployment ID must look like dep-${environment}-<name>`);
  requireValue((deploymentTypes as readonly string[]).includes(type), `unknown deployment type: ${type}`);
  const deploymentType = type as DeploymentType;
  const count = rank(deploymentType) + 2;
  requireValue(refs.length === count, `${deploymentType} takes exactly ${count} receipt references`);
  const [core, fleet, relayer, nameStack] = refs;
  return {
    deploymentId,
    deploymentType,
    core: parseCatalogRef(core, environment, 'deployments/bridge/'),
    fleet: parseCatalogRef(fleet, environment, 'deployments/fleet/'),
    ...(relayer === undefined ? {} : { relayer: parseCatalogRef(relayer, environment, 'deployments/relayer/') }),
    ...(nameStack === undefined ? {} :
      { nameStack: parseCatalogRef(nameStack, environment, 'deployments/name-stack/') }),
  };
}

// Checks 1 to 6, 10 to 13 and 16 to 18: everything that reads only catalog records.
export function resolveRecords(request: ComposeRequest, environment: string, catalog: Catalog): Records {
  const core = parseCoreReceipt(catalog.fetch(request.core));
  requireValue(core.environment === environment && request.core.path === catalogPath(environment,
    `deployments/bridge/${core.bridgeId}/${request.core.sha256}.json`), 'core reference differs from its receipt');
  const target = record(catalog.fetch(core.target), 'target');
  requireValue(target.environment === environment && `brg-${environment}-${target.id}` === core.bridgeId &&
    target.chainId === core.l1ChainId && equalHex(target.genesisHash, core.l1GenesisHash) &&
    target.rollupVersion === core.rollupVersion && equalHex(target.rollup, core.rollup),
  'target differs from core receipt');
  requireValue(sameRef(request.core, catalog.current(catalogPath(environment, `deployments/bridge/${core.bridgeId}/`))),
    'core reference is not the bridge\'s current revision');

  const fleetId = unitId(request.fleet, environment, 'fleet');
  const fleet = record(catalog.fetch(request.fleet), 'fleet receipt');
  requireValue(fleet.schemaVersion === 1 && fleet.environment === environment && fleet.fleetId === fleetId &&
    record(fleet.readiness, 'fleet readiness').ready === true, 'fleet receipt is not a ready fleet');
  // The fleet keeps the core revision its host release was built with; any revision of this bridge serves.
  requireSameBridge(catalog.fetch, parseCatalogRef(fleet.core, environment, 'deployments/bridge/'), request.core,
    'fleet serves another bridge');
  requireValue(sameRef(request.fleet, catalog.current(catalogPath(environment, `deployments/fleet/${fleetId}/`))),
    'fleet reference is not the fleet\'s current revision');
  const host = parseHostRelease(catalog.fetch(parseCatalogRef(fleet.host, environment, 'deployments/host/')),
    environment);
  requireHostBridge(host, core as unknown as Json, request.core, catalog.fetch);
  const outputs = record(fleet.outputs, 'fleet outputs');
  const services = record(outputs.services, 'fleet service outputs');
  stringField(services.router_url, 'fleet router URL', /^https:\/\/[^/@]+$/);
  const serviceRefs = record(fleet.services, 'fleet services');
  for (const name of ['registrar', 'router'] as const) {
    const ref = parseCatalogRef(serviceRefs[name], environment, `deployments/service/${name}/`);
    const image = record(catalog.fetch(ref), `${name} record`);
    requireValue(image.service === name && image.image === services[`${name}_image`],
      `${name} record differs from the image the fleet applied`);
  }
  const records: Records = { request, environment, core, target, fleetId, fleet, host };
  if (!request.relayer) return records;

  const relayerId = unitId(request.relayer, environment, 'relayer');
  const relayer = record(catalog.fetch(request.relayer), 'relayer receipt');
  requireValue(relayer.schemaVersion === 1 && relayer.stage === 'verified' && relayer.environment === environment &&
    relayer.relayerId === relayerId && record(relayer.readiness, 'relayer readiness').submission === true,
  'relayer receipt is not a verified submitting relayer');
  stringField(relayer.signerAddress, 'relayer signer address', address);
  // The relayer uses the periphery addresses, so it must run on the current core revision itself.
  requireValue(sameRef(relayer.core, request.core), 'relayer serves another core revision');
  requireValue(equalHex(record(relayer.runtime, 'relayer runtime').portal_address, core.portal),
    'relayer serves another Portal');
  requireValue(sameRef(request.relayer, catalog.current(catalogPath(environment, `deployments/relayer/${relayerId}/`))),
    'relayer reference is not the relayer\'s current revision');
  const operationsRef = parseCatalogRef(relayer.operations, environment, 'deployments/operations/');
  const operations = record(catalog.fetch(operationsRef), 'operations receipt');
  requireValue(operations.schemaVersion === 1 && operations.stage === 'verified' &&
    operations.environment === environment && operations.bridgeId === core.bridgeId &&
    sameRef(operations.target, core.target), 'operations pair belongs to another target');
  stringField(record(operations.executor, 'executor').address, 'executor address', address);
  stringField(record(operations.broadcaster, 'broadcaster').address, 'Broadcaster address', bytes32);
  const relayerFleetRef = parseCatalogRef(relayer.fleet, environment, `deployments/fleet/${fleetId}/`);
  const relayerFleet = record(catalog.fetch(relayerFleetRef), 'relayer fleet receipt');
  requireValue(record(record(relayerFleet.outputs, 'relayer fleet outputs').services,
    'relayer fleet services').router_url === services.router_url,
  'relayer takes its enclave URL from another router');
  Object.assign(records, { relayer, operationsRef, operations });
  if (!request.nameStack) return records;

  const nameStackId = unitId(request.nameStack, environment, 'name-stack');
  const nameStack = record(catalog.fetch(request.nameStack), 'name stack receipt');
  requireValue(nameStack.schemaVersion === 3 && nameStack.stage === 'activated' &&
    nameStack.environment === environment && nameStack.namestackId === nameStackId,
  'name stack receipt is not an activated name stack');
  requireValue(sameRef(request.nameStack,
    catalog.current(catalogPath(environment, `deployments/name-stack/${nameStackId}/`))),
  'name stack reference is not the name stack\'s current revision');
  const provisionedRef = parseCatalogRef(nameStack.provisioned, environment,
    `deployments/name-stack/${nameStackId}/`);
  const provisioned = record(catalog.fetch(provisionedRef), 'provisioned name stack receipt');
  requireValue(provisioned.schemaVersion === 3 && provisioned.stage === 'provisioned' &&
    provisioned.namestackId === nameStackId, 'activation names another provisioned receipt');
  requireValue(equalHex(record(provisioned.contracts, 'name stack contracts').portalAddress, core.portal),
    'name stack contracts reference another Portal');
  requireValue(sameRef(provisioned.operations, operationsRef) && sameRef(provisioned.target, core.target) &&
    sameRef(nameStack.operations, operationsRef), 'name stack anchors differ from the entry');
  for (const ref of [provisioned.core, nameStack.core]) {
    requireSameBridge(catalog.fetch, parseCatalogRef(ref, environment, 'deployments/bridge/'), request.core,
      'name stack serves another bridge');
  }
  requireValue(String(record(nameStack.relayer, 'name stack relayer').path)
    .startsWith(catalogPath(environment, `deployments/relayer/${relayerId}/`)),
  'name stack was activated with another relayer');
  return Object.assign(records, { nameStackId, nameStack, provisioned });
}

export type LiveState = { portalOwner: string; warnings: string[] };

export type EntryMeta = { gitSha: string; deployedAt: string; updatedAt: string };

// Parses the records into the type's full list of flat fields.
export function buildEntry(records: Records, live: LiveState, meta: EntryMeta): Entry {
  const { core, target, fleet, host } = records;
  const services = record(record(fleet.outputs, 'fleet outputs').services, 'fleet service outputs');
  const bridge: BridgeEntry = {
    deploymentId: records.request.deploymentId,
    bridgeId: core.bridgeId,
    deploymentType: records.request.deploymentType,
    warnings: [...live.warnings].sort(),
    gitSha: meta.gitSha,
    deployedAt: meta.deployedAt,
    updatedAt: meta.updatedAt,
    chainId: String(core.l1ChainId),
    token: stringField(target.underlyingAddress, 'target underlying', address),
    portal: core.portal,
    portalOwner: live.portalOwner,
    l2Token: core.token,
    rollupVersion: core.rollupVersion,
    certManager: core.certManager,
    nitroValidator: core.nitroValidator,
    fpcFunder: core.fpcFunder,
    fpcBeneficiary: core.claimFpc.beneficiary,
    fpcBeneficiarySalt: core.claimFpc.salt,
    proverSubsidy: core.proverSubsidy,
    withdrawalSubsidy: core.withdrawalSubsidy ?? zeroAddress,
    plainWithdrawalExecutor: core.plainWithdrawalExecutor,
    frozenNotesRefundVerifier: core.frozenNotesRefundVerifier,
    frozenDepositRefundVerifier: core.frozenDepositRefundVerifier,
    unprocessedDepositRefundVerifier: core.unprocessedDepositRefundVerifier,
    frozenNotesRefundVkSha256: core.frozenNotesRefundVkSha256,
    frozenDepositRefundVkSha256: core.frozenDepositRefundVkSha256,
    unprocessedDepositRefundVkSha256: core.unprocessedDepositRefundVkSha256,
    pcr0: host.measurements.PCR0.toLowerCase(),
    // The relayer derives its enclave URL the same way (oxide-relayer config/deployment_receipts.ts).
    enclaveUrl: new URL('/rpc', stringField(services.router_url, 'fleet router URL')).href,
  };
  if (!records.relayer || !records.operations) return bridge;
  const relayed: RelayedEntry = {
    ...bridge,
    operationExecutor: stringField(record(records.operations.executor, 'executor').address, 'executor', address),
    l2Broadcaster: stringField(record(records.operations.broadcaster, 'broadcaster').address, 'Broadcaster',
      bytes32),
    withdrawalProtocol: 'l1-operation',
    relayerAddress: stringField(records.relayer.signerAddress, 'relayer signer address', address),
  };
  if (!records.provisioned) return relayed;
  const contracts = record(records.provisioned.contracts, 'name stack contracts');
  const contract = (name: string) => stringField(contracts[name], `name stack ${name}`, address);
  const publicUrl = stringField(record(records.provisioned.runtime, 'name stack runtime').public_url,
    'resolver public URL', /^https:\/\/[^@]+$/);
  return {
    ...relayed,
    nameRegistry: contract('nameRegistryAddress'),
    accountMetadataRegistry: contract('accountMetadataRegistryAddress'),
    registrationController: contract('registrationControllerAddress'),
    namePortal: contract('namePortalAddress'),
    sipaFactory: contract('sipaFactoryAddress'),
    depositSIPAImplementation: contract('depositSIPAAddress'),
    registrationSIPAImplementation: contract('registrationSIPAAddress'),
    sipaResolver: contract('resolverAddress'),
    resolverProofVerifier: contract('resolverVerifierAddress'),
    zkTranscriptLib: contract('resolverTranscriptAddress'),
    accountFactory: stringField(record(records.provisioned.accountFactoryPins, 'account factory pins').factory,
      'account factory', address),
    entryPoint: contract('entryPointAddress'),
    paymaster: zeroAddress,
    resolverGatewayUrl: `${publicUrl.replace(/\/+$/, '')}/{sender}/{data}.json`,
    ensDomain: '',
    ensNode: '',
    accountServiceUrl: '',
  };
}

// The fields `nextRevision` relies on; the rest of a stored entry is compared as written.
function parseStoredEntry(value: unknown): Entry {
  const entry = record(value, 'current entry');
  requireValue((deploymentTypes as readonly unknown[]).includes(entry.deploymentType) &&
    typeof entry.deploymentId === 'string' && typeof entry.bridgeId === 'string' &&
    typeof entry.deployedAt === 'string' && Array.isArray(entry.warnings),
  'current entry is not a composed deployment entry');
  stringField(entry.portal, 'current entry Portal', address);
  return entry as Entry;
}

// The fields that decide whether a revision differs from the current entry.
function contents(entry: Entry): string {
  const { gitSha: _gitSha, deployedAt: _deployedAt, updatedAt: _updatedAt, ...rest } = entry;
  return JSON.stringify(rest);
}

// Returns the revision to publish, or undefined when it would only change provenance or timestamps.
export function nextRevision(current: Entry | undefined, candidate: Entry): Entry | undefined {
  if (!current) {
    requireValue(!candidate.warnings.includes('portal-frozen'),
      'the Portal is frozen; a new deployment that can only refund is not published');
    return candidate;
  }
  requireValue(current.deploymentId === candidate.deploymentId, 'current entry is another deployment');
  // A deployment ID stays on the core it was first composed with; a new core needs a new deployment ID.
  requireValue(current.bridgeId === candidate.bridgeId && equalHex(current.portal, candidate.portal),
    `deployment ${current.deploymentId} is bound to ${current.bridgeId}`);
  requireValue(rank(candidate.deploymentType) >= rank(current.deploymentType),
    `lowering ${current.deploymentType} to ${candidate.deploymentType} would strand names and SIPA addresses`);
  if (contents(current) === contents(candidate)) return undefined;
  return { ...candidate, deployedAt: current.deployedAt };
}

function cast(rpc: string, args: string[]): string {
  return run('cast', [...args, '--rpc-url', rpc]).stdout.trim();
}

function call(rpc: string, contract: string, signature: string, args: string[] = []): string {
  return cast(rpc, ['call', contract, signature, ...args]);
}

function requireEqual(actual: string, expected: unknown, name: string): void {
  requireValue(equalHex(actual, expected), `${name} differs: ${actual} is not ${String(expected)}`);
}

function terraformOutputs(values: Json): Json {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }]));
}

// Checks 7 to 9, the periphery and the bridge warnings.
async function liveBridge(records: Records, rpc: string, node: ReturnType<typeof deploymentAztecNode>,
  warnings: string[]): Promise<string> {
  const { core, target, host, fleet } = records;
  requireValue(cast(rpc, ['chain-id']) === String(core.l1ChainId), 'L1 RPC chain differs from core receipt');
  requireEqual(cast(rpc, ['block', '0', '--field', 'hash']), core.l1GenesisHash, 'L1 genesis');
  const portal = core.portal;
  requireEqual(cast(rpc, ['codehash', portal]), core.portalDeployment.codeHash, 'Portal code hash');
  requireValue(call(rpc, portal, '$initialized()(bool)') === 'true', 'Portal is not initialized');
  for (const [signature, expected, name] of [
    ['$l2Portal()(bytes32)', core.token, 'Portal L2 token'],
    ['UNDERLYING()(address)', target.underlyingAddress, 'Portal underlying'],
    ['REGISTRY()(address)', target.registryAddress, 'Portal Registry'],
    ['ROLLUP()(address)', target.rollup, 'Portal Rollup'],
    ['INBOX()(address)', target.inbox, 'Portal Inbox'],
    ['OUTBOX()(address)', target.outbox, 'Portal Outbox'],
    ['TEE_CERT_MANAGER()(address)', core.certManager, 'Portal CertManager'],
    ['TEE_NITRO_VALIDATOR()(address)', core.nitroValidator, 'Portal NitroValidator'],
    ['FROZEN_NOTES_REFUND_VERIFIER()(address)', core.frozenNotesRefundVerifier, 'frozen-notes verifier'],
    ['FROZEN_DEPOSIT_REFUND_VERIFIER()(address)', core.frozenDepositRefundVerifier, 'frozen-deposit verifier'],
    ['UNPROCESSED_DEPOSIT_REFUND_VERIFIER()(address)', core.unprocessedDepositRefundVerifier,
      'unprocessed-deposit verifier'],
  ] as [string, unknown, string][]) requireEqual(call(rpc, portal, signature), expected, name);
  // The periphery this core revision names runs the code it recorded and points at this Portal.
  const periphery = core.peripheryDeployment;
  for (const [name, contract, proof, getter, expected] of [
    ['PlainWithdrawalExecutor', core.plainWithdrawalExecutor, periphery.plainWithdrawalExecutor, 'PORTAL()(address)', portal],
    ['ProverSubsidy', core.proverSubsidy, periphery.proverSubsidy, 'PORTAL()(address)', portal],
    ...(core.withdrawalSubsidy === null ? [] : [['WithdrawalSubsidy', core.withdrawalSubsidy,
      periphery.withdrawalSubsidy, 'EXECUTOR()(address)', core.plainWithdrawalExecutor]]),
  ] as [string, string, DeploymentProof, string, string][]) {
    requireEqual(cast(rpc, ['codehash', contract]), proof.codeHash, `${name} code hash`);
    requireEqual(call(rpc, contract, getter), expected, `${name} ${getter.slice(0, getter.indexOf('('))}`);
  }
  await verifyCheckpointedL2Token(node, core.token, portal, String(core.l1ChainId), core.rollup);

  const pcr0Hash = run('cast', ['keccak', `0x${host.measurements.PCR0}`]).stdout.trim();
  requireValue(bytes32.test(pcr0Hash) && !equalHex(pcr0Hash, debugPcr0Hash), 'host PCR0 is the debug PCR0');
  requireValue(call(rpc, portal, '$approvedTeePcr0(bytes32)(bool)', [pcr0Hash]) === 'true',
    'host PCR0 is not approved on the Portal');

  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-compose-fleet-'));
  try {
    const outputs = record(fleet.outputs, 'fleet outputs');
    for (const stage of ['services', 'releases'] as const) {
      writeFileSync(path.join(directory, `${stage}-outputs.json`),
        JSON.stringify(terraformOutputs(record(outputs[stage], `fleet ${stage} outputs`))));
    }
    run('bash', [path.join(root, 'tools/deploy/bash/tee/verify_tee_fleet.sh'), records.fleetId, directory],
      { inherit: true });
    const readiness = record(parseJson(readFileSync(path.join(directory, 'readiness.json')), 'fleet readiness'),
      'fleet readiness');
    requireValue(readiness.ready === true && readiness.hostReleaseId === host.hostReleaseId,
      'no READY host from this host release');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  if (call(rpc, portal, '$frozen()(bool)') === 'true') warnings.push('portal-frozen');
  const canonical = call(rpc, String(target.registryAddress), 'getCanonicalRollup()(address)');
  if (!equalHex(canonical, core.rollup)) warnings.push('rollup-not-canonical');
  return stringField(call(rpc, portal, 'owner()(address)'), 'Portal owner', address);
}

// Checks 14 and 15 and the relayer warning.
async function liveRelayed(records: Records, rpc: string, node: ReturnType<typeof deploymentAztecNode>,
  warnings: string[]): Promise<void> {
  const operations = records.operations!;
  const relayer = records.relayer!;
  const executor = record(operations.executor, 'executor');
  requireEqual(cast(rpc, ['codehash', String(executor.address)]), executor.codeHash, 'OperationExecutor code hash');
  const broadcaster = record(operations.broadcaster, 'broadcaster');
  const instance = await node.getContract(AztecAddress.fromStringUnsafe(String(broadcaster.address)), 'checkpointed');
  requireValue(instance && equalHex(instance.currentContractClassId.toString(), broadcaster.classId),
    'Broadcaster is not visible at the checkpointed tip');
  const foundation = record(relayer.foundation, 'relayer foundation outputs');
  await requireRelayerRunning({
    aws_region: stringField(foundation.aws_region, 'relayer AWS region'),
    environment: records.environment,
    relayer_id: String(relayer.relayerId),
    portal_address: records.core.portal.toLowerCase(),
  }, foundation, record(relayer.runtime, 'relayer runtime outputs'), 'submission');
  const minimum = BigInt(process.env.DEPLOYMENT_MIN_RELAYER_BALANCE_WEI ?? defaultMinRelayerBalanceWei);
  const balance = castUint(cast(rpc, ['balance', String(relayer.signerAddress)]));
  if (balance < minimum) warnings.push('relayer-signer-low-balance');
}

// Checks 16 to 20 against live state.
async function liveFull(records: Records, bucket: string, rpc: string): Promise<void> {
  const current = await requireCurrentNameStack(bucket, records.environment, records.nameStackId!);
  requireValue(current.ref.path === records.request.nameStack!.path, 'name stack moved during composition');
  const contracts = record(records.provisioned!.contracts, 'name stack contracts');
  requireEqual(call(rpc, String(contracts.nameRegistryAddress), 'resolver()(address)'), contracts.resolverAddress,
    'NameRegistry resolver');
  const ccip = record(record(records.nameStack!.smoke, 'activation smoke').ccip, 'activation CCIP request');
  const response = await fetch(stringField(ccip.url, 'CCIP URL'), { signal: AbortSignal.timeout(30_000) });
  requireValue(response.ok, `resolver gateway returned HTTP ${response.status}`);
  const proof = stringField(record(await response.json(), 'gateway response').data, 'gateway proof', /^0x[a-fA-F0-9]+$/);
  const resolved = call(rpc, String(contracts.resolverAddress), 'resolveWithProof(bytes,bytes)(bytes)',
    [proof, stringField(ccip.extraData, 'CCIP extra data', /^0x[a-fA-F0-9]+$/)]);
  requireValue(/^0x0{24}[a-fA-F0-9]{40}$/.test(resolved), 'the Resolver rejected the gateway proof');
}

export async function liveChecks(records: Records, bucket: string): Promise<LiveState> {
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const node = deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL'));
  const warnings: string[] = [];
  const portalOwner = await liveBridge(records, rpc, node, warnings);
  if (records.relayer) await liveRelayed(records, rpc, node, warnings);
  if (records.nameStack) await liveFull(records, bucket, rpc);
  return { portalOwner, warnings };
}

function s3Catalog(bucket: string): Catalog & { pointer(prefix: string): CatalogPointer | undefined } {
  const pointer = (prefix: string) => {
    const [base, environment] = prefix.split('/');
    const suffix = prefix.slice(`${base}/${environment}/`.length);
    return readCatalogPointer(bucket, environment!, `${suffix}current.json`, suffix);
  };
  return {
    fetch: ref => fetchCatalogJson(bucket, ref),
    current: prefix => pointer(prefix)?.ref,
    pointer,
  };
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export async function composeDeployment(args: string[]): Promise<void> {
  const [mode, deploymentId, type, directory, bucket, ...refFiles] = args;
  requireValue((mode === 'plan' || mode === 'publish') && deploymentId && type && directory && bucket,
    'usage: compose_deployment plan|publish DEPLOYMENT_ID TYPE OUT_DIR BUCKET CORE_REF FLEET_REF ' +
    '[RELAYER_REF [NAME_STACK_REF]]');
  const environment = deployEnvironment().name;
  const request = parseRequest(deploymentId, type, refFiles.map(file => parseJson(readFileSync(file), file)),
    environment);
  const gitSha = mode === 'publish' ? cleanCommit() : output('git', ['rev-parse', 'HEAD']);
  const catalog = s3Catalog(bucket);
  const records = resolveRecords(request, environment, catalog);
  const entryPrefix = catalogPath(environment, `deployments/entry/${deploymentId}/`);
  const pointer = catalog.pointer(entryPrefix);
  if (pointer) {
    requireValue(pointer.ref.path === `${entryPrefix}${pointer.ref.sha256}.json`, 'entry pointer names a non-entry');
  }
  const current = pointer ? parseStoredEntry(catalog.fetch(pointer.ref)) : undefined;
  const live = await liveChecks(records, bucket);
  const now = new Date().toISOString();
  const candidate = buildEntry(records, live, { gitSha, deployedAt: now, updatedAt: now });
  const revision = nextRevision(current, candidate);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeJson(path.join(directory, 'request.json'), request);
  writeJson(path.join(directory, 'entry.json'), revision ?? current);
  if (!revision) {
    console.log(`Deployment ${deploymentId} is unchanged; nothing to publish`);
    return;
  }
  if (mode === 'plan') {
    console.log(`Deployment ${deploymentId} would publish a ${current ? 'new revision' : 'first entry'}` +
      ` (${revision.deploymentType}, warnings: ${revision.warnings.join(', ') || 'none'})`);
    return;
  }
  // The composer is the only writer of these paths; the pointer write fails if another run moved it meanwhile.
  const suffix = `deployments/entry/${deploymentId}`;
  const entryRef = publishCatalogJson(bucket, environment, suffix, revision);
  const requestRef = publishCatalogJson(bucket, environment, `${suffix}/requests`, {
    schemaVersion: 1, environment, bridgeId: records.core.bridgeId, entry: entryRef, ...request,
    gitSha, composedAt: now,
  });
  writeCatalogPointer(bucket, environment, `${suffix}/current.json`, entryRef, pointer);
  writeJson(path.join(directory, 'entry-ref.json'), entryRef);
  writeJson(path.join(directory, 'request-ref.json'), requestRef);
  console.log(JSON.stringify(entryRef, null, 2));
}
