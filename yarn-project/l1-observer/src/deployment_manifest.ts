import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';

import { type Address, type PublicClient, getAddress, isAddress } from 'viem';

const MANIFEST_SCHEMA_VERSION = '5';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const AZTEC_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const ROLLUP_VERSION_PATTERN = /^[0-9]+$/;

const PROD_CHAIN_ID = '1';
const PROD_INTERNAL_TEST_LABELS_BEFORE_PUBLIC_V6 = new Set(['v1', 'v2', 'v3', 'v4', 'v5']);

export interface DeploymentManifest {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  deployments: Deployment[];
}

export const SIPA_FACTORY_FIELDS = ['depositSIPAFactory', 'registrationSIPAFactory', 'addPasskeySIPAFactory'] as const;

export interface Deployment {
  portal: Address;
  label: string;
  chainId: string;
  token: Address;
  depositSIPAFactory?: Address;
  registrationSIPAFactory?: Address;
  addPasskeySIPAFactory?: Address;
  earlierSIPAFactories: Address[];
  accountFactory?: Address;
  nameRegistry?: Address;
  forwardingTable?: Address;
  operationExecutor?: Address;
  feeToken?: Address;
  swapEscrowFactory?: Address;
  swapEscrowFactoryV2?: Address;
  cctpBridgeEscrowFactory?: Address;
  acrossBridgeEscrowFactory?: Address;
  depositSubsidy: Address;
  withdrawalSubsidy: Address;
  stablecoinWithdrawalSubsidy?: Address;
  proverSubsidy: Address;
  fpcFunder: Address;
  l2Token: string;
  rollupVersion: string;
  l2Broadcaster?: string;
  migrationSources?: MigrationSource[];
}

export interface MigrationSource {
  subsidy: Address;
  portal: Address;
  executor: Address;
  payoutToken: Address;
  fromBlock?: string;
}

export type PortalTokens = Map<Address, Address>;

type DeploymentAddressField = {
  [K in keyof Deployment]-?: NonNullable<Deployment[K]> extends Address ? K : never;
}[keyof Deployment];

type RequiredAddressField = {
  [K in keyof Deployment]-?: Deployment[K] extends Address ? K : never;
}[keyof Deployment];

export async function readManifest(url: string, fetchFn: typeof fetch = fetch): Promise<DeploymentManifest> {
  const response = await fetchFn(url);
  if (!response.ok) {
    throw new Error(`deployment env manifest fetch ${url} returned HTTP ${response.status}`);
  }
  return parseManifest(url, await response.json());
}

export function parseManifest(url: string, value: unknown): DeploymentManifest {
  const document = asRecord(value);
  if (document.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `deployment env manifest ${url} has unsupported schemaVersion ${JSON.stringify(document.schemaVersion)} (want "${MANIFEST_SCHEMA_VERSION}")`,
    );
  }
  if (!Array.isArray(document.deployments)) {
    throw new Error(`deployment env manifest ${url} has no deployments array`);
  }
  if (document.deployments.length === 0) {
    throw new Error(`deployment env manifest ${url} lists no deployments`);
  }
  const groups = document.deployments.flatMap((value, index) =>
    isPreLaunchEntry(value) ? [] : [parseBridges(url, value, `deployments[${index}]`)],
  );
  if (groups.length === 0) {
    throw new Error(`deployment env manifest ${url} lists only pre-launch deployments`);
  }
  assertUniqueLabels(url, groups);
  const entries = onePerPortal(
    url,
    groups.flatMap(group => group.entries),
  );
  const deployments = entries.map(entry => entry.deployment);
  const manifest: DeploymentManifest = { schemaVersion: MANIFEST_SCHEMA_VERSION, deployments };
  manifestChainId(manifest);
  defaultToken(manifest);
  return manifest;
}

function isPreLaunchEntry(entry: unknown): boolean {
  const { chainId, label } = asRecord(entry);
  return (
    chainId === PROD_CHAIN_ID && typeof label === 'string' && PROD_INTERNAL_TEST_LABELS_BEFORE_PUBLIC_V6.has(label)
  );
}

interface ParsedEntry {
  where: string;
  deployment: Deployment;
}

interface ParsedDeployment {
  where: string;
  label: string;
  entries: ParsedEntry[];
}

function parseBridges(url: string, value: unknown, where: string): ParsedDeployment {
  const { bridges, ...shared } = asRecord(value);
  if (!Array.isArray(bridges) || bridges.length === 0) {
    throw new Error(`${url} ${where}.bridges is missing or empty: ${JSON.stringify(bridges)}`);
  }
  const entries = bridges.map((bridge, index) => {
    const bridgeWhere = `${where}.bridges[${index}]`;
    const entry = { ...shared, ...asRecord(bridge), label: shared.label };
    return { where: bridgeWhere, deployment: parseDeployment(entry, `${url} ${bridgeWhere}`) };
  });
  return { where, label: entries[0].deployment.label, entries };
}

function assertUniqueLabels(url: string, groups: ParsedDeployment[]): void {
  groups.forEach((group, index) => {
    const earlier = groups.slice(0, index).find(other => other.label === group.label);
    if (earlier !== undefined) {
      throw new Error(
        `deployment env manifest ${url} lists label ${group.label} twice: ${earlier.where} and ${group.where}`,
      );
    }
  });
}

function onePerPortal(url: string, entries: ParsedEntry[]): ParsedEntry[] {
  const byPortal = new Map<string, ParsedEntry>();
  for (const parsed of entries) {
    const { where, deployment } = parsed;
    const portal = deployment.portal.toLowerCase();
    const earlier = byPortal.get(portal);
    if (earlier === undefined) {
      byPortal.set(portal, parsed);
      continue;
    }
    const differs = (Object.keys(deployment) as (keyof Deployment)[]).find(
      field => field !== 'label' && JSON.stringify(earlier.deployment[field]) !== JSON.stringify(deployment[field]),
    );
    if (earlier.deployment.label === deployment.label || differs !== undefined) {
      const reason = differs === undefined ? 'in one deployment' : `with another ${differs}`;
      throw new Error(
        `deployment env manifest ${url} lists portal ${deployment.portal} twice ${reason}: ${earlier.where} (${earlier.deployment.label}) and ${where} (${deployment.label})`,
      );
    }
  }
  return [...byPortal.values()];
}

export async function readPortalTokens(
  client: Pick<PublicClient, 'readContract'>,
  manifest: DeploymentManifest,
): Promise<PortalTokens> {
  const underlyings = await Promise.all(
    manifest.deployments.map(deployment =>
      client.readContract({ address: deployment.portal, abi: OxidePortalAbi, functionName: 'UNDERLYING' }),
    ),
  );
  return new Map(manifest.deployments.map((deployment, index) => [deployment.portal, getAddress(underlyings[index])]));
}

export function portalToken(tokens: PortalTokens, portal: Address): Address {
  const token = tokens.get(portal);
  if (token === undefined) {
    throw new Error(`no token was read for portal ${portal}`);
  }
  return token;
}

export function manifestChainId(manifest: DeploymentManifest): number {
  const value = agreedValue(manifest, 'chainId');
  const chainId = Number(value);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`invalid deployment env manifest chainId: ${value}`);
  }
  return chainId;
}

export function singleAddress(manifest: DeploymentManifest, field: RequiredAddressField): Address {
  return agreedValue(manifest, field);
}

export function defaultToken(manifest: DeploymentManifest): Address {
  const feeTokens = new Set(manifest.deployments.flatMap(deployment => deployment.feeToken ?? []));
  if (feeTokens.size > 1) {
    throw new Error(`deployment env manifest entries disagree on feeToken: ${[...feeTokens].join(', ')}`);
  }
  const [feeToken] = feeTokens;
  return feeToken ?? singleAddress(manifest, 'token');
}

export function distinctAddresses(manifest: DeploymentManifest, field: DeploymentAddressField): Address[] {
  const addresses = new Set(manifest.deployments.flatMap(deployment => deployment[field] ?? []));
  addresses.delete(ZERO_ADDRESS);
  return [...addresses];
}

export function distinctSIPAFactories(manifest: DeploymentManifest): Address[] {
  return [...new Set(manifest.deployments.flatMap(deployment => sipaFactoriesOf(deployment)))];
}

export function sipaFactoriesOf(deployment: Deployment): Address[] {
  const current = SIPA_FACTORY_FIELDS.flatMap(field => deployment[field] ?? []);
  return [...new Set([...current, ...deployment.earlierSIPAFactories])];
}

export function portalAddresses(manifest: DeploymentManifest): Address[] {
  return manifest.deployments.map(deployment => deployment.portal);
}

function agreedValue<K extends keyof Deployment>(manifest: DeploymentManifest, field: K): Deployment[K] {
  const [first, ...rest] = manifest.deployments;
  const other = rest.find(deployment => deployment[field] !== first[field]);
  if (other !== undefined) {
    throw new Error(
      `deployment env manifest entries disagree on ${field}: ${first.portal} has ${first[field]}, ${other.portal} has ${other[field]}`,
    );
  }
  return first[field];
}

const LEGACY_FIELD_NAMES: Record<string, string> = {
  depositSubsidy: 'depositSubsidyManager',
  withdrawalSubsidy: 'withdrawalSubsidyManager',
  l2Broadcaster: 'l2SipaBroadcaster',
};

function parseDeployment(value: unknown, where: string): Deployment {
  const raw = asRecord(value);
  const legacy = Object.values(LEGACY_FIELD_NAMES).some(name => raw[name] !== undefined);
  const entry = withLegacyFieldNames(raw);
  return {
    portal: contractField(entry, 'portal', where),
    label: stringField(entry, 'label', where),
    chainId: stringField(entry, 'chainId', where),
    token: contractField(entry, 'token', where),
    depositSIPAFactory: optionalContractField(entry, 'depositSIPAFactory', where),
    registrationSIPAFactory: optionalContractField(entry, 'registrationSIPAFactory', where),
    addPasskeySIPAFactory: optionalContractField(entry, 'addPasskeySIPAFactory', where),
    earlierSIPAFactories: earlierSIPAFactoriesOf(entry, where),
    accountFactory: optionalContractField(entry, 'accountFactory', where),
    nameRegistry: optionalContractField(entry, 'nameRegistry', where),
    forwardingTable: optionalContractField(entry, 'forwardingTable', where),
    operationExecutor: optionalContractField(entry, 'operationExecutor', where),
    feeToken: optionalContractField(entry, 'feeToken', where),
    swapEscrowFactory: optionalContractField(entry, 'swapEscrowFactory', where),
    swapEscrowFactoryV2:
      optionalContractField(entry, 'swapEscrowFactoryV2', where) ??
      featureContractOf(entry, { project: 'swap', contract: 'swapEscrowFactory' }, where),
    cctpBridgeEscrowFactory:
      optionalContractField(entry, 'cctpBridgeEscrowFactory', where) ??
      featureContractOf(entry, { project: 'cctp', contract: 'cctpBridgeEscrowFactory' }, where),
    acrossBridgeEscrowFactory:
      optionalContractField(entry, 'acrossBridgeEscrowFactory', where) ??
      featureContractOf(entry, { project: 'across', contract: 'acrossBridgeEscrowFactory' }, where),
    depositSubsidy: blankAddress(entry.depositSubsidy) ? ZERO_ADDRESS : addressField(entry, 'depositSubsidy', where),
    withdrawalSubsidy: addressField(entry, 'withdrawalSubsidy', where),
    stablecoinWithdrawalSubsidy: optionalContractField(entry, 'stablecoinWithdrawalSubsidy', where),
    proverSubsidy:
      legacy && entry.proverSubsidy === undefined ? ZERO_ADDRESS : addressField(entry, 'proverSubsidy', where),
    fpcFunder: addressField(entry, 'fpcFunder', where),
    l2Token: aztecAddressField(entry, 'l2Token', where),
    rollupVersion: rollupVersionField(entry, where),
    l2Broadcaster: entry.l2Broadcaster === undefined ? undefined : aztecAddressField(entry, 'l2Broadcaster', where),
    migrationSources: migrationSourcesOf(entry, where),
  };
}

function earlierSIPAFactoriesOf(entry: Record<string, unknown>, where: string): Address[] {
  const revisions = Array.isArray(entry.revisions) ? entry.revisions.map(asRecord) : [];
  const field = (name: string) =>
    revisions.flatMap((revision, index) => {
      const address = blankAddress(revision[name])
        ? undefined
        : addressField(revision, name, `${where}.revisions[${index}]`);
      return address === undefined || address === ZERO_ADDRESS ? [] : [getAddress(address)];
    });
  return [...new Set(SIPA_FACTORY_FIELDS.flatMap(field))];
}

function migrationSourcesOf(entry: Record<string, unknown>, where: string): MigrationSource[] | undefined {
  const sources = Object.entries(asRecord(entry.features)).flatMap(([key, value]) => {
    const feature = asRecord(value);
    if (feature.project !== 'migration' || asRecord(feature.bridges).destination !== entry.bridgeId) {
      return [];
    }
    const featureWhere = `${where}.features.${key}`;
    const contracts = asRecord(feature.contracts);
    const variables = asRecord(feature.variables);
    return [
      {
        subsidy: contractField(contracts, 'migrationExecutorSubsidy', `${featureWhere}.contracts`),
        portal: contractField(variables, 'sourcePortal', `${featureWhere}.variables`),
        executor: contractField(contracts, 'migrationExecutor', `${featureWhere}.contracts`),
        payoutToken: contractField(variables, 'payoutToken', `${featureWhere}.variables`),
        fromBlock: deployedAtBlockOf(entry, where),
      },
    ];
  });
  return sources.length === 0 ? undefined : sources;
}

function featureContractOf(
  entry: Record<string, unknown>,
  { project, contract }: { project: string; contract: string },
  where: string,
): Address | undefined {
  const contracts = Object.entries(asRecord(entry.features)).flatMap(([key, value]) => {
    const feature = asRecord(value);
    if (feature.project !== project || !Object.values(asRecord(feature.bridges)).includes(entry.bridgeId)) {
      return [];
    }
    return [contractField(asRecord(feature.contracts), contract, `${where}.features.${key}.contracts`)];
  });
  if (contracts.length > 1) {
    throw new Error(`${where} has more than one ${project} feature: ${contracts.join(', ')}`);
  }
  return contracts[0];
}

function deployedAtBlockOf(entry: Record<string, unknown>, where: string): string | undefined {
  const value = entry.deployedAtBlock;
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
    throw new Error(`${where}.deployedAtBlock is not a block number: ${JSON.stringify(value)}`);
  }
  return value;
}

function withLegacyFieldNames(entry: Record<string, unknown>): Record<string, unknown> {
  const renamed = { ...entry };
  for (const [name, legacyName] of Object.entries(LEGACY_FIELD_NAMES)) {
    if (renamed[name] === undefined && renamed[legacyName] !== undefined) {
      renamed[name] = renamed[legacyName];
    }
  }
  return renamed;
}

function aztecAddressField(entry: Record<string, unknown>, name: string, where: string): string {
  const value = stringField(entry, name, where);
  if (!AZTEC_ADDRESS_PATTERN.test(value)) {
    throw new Error(`${where}.${name} is not an Aztec address: ${JSON.stringify(value)}`);
  }
  return value.toLowerCase();
}

function rollupVersionField(entry: Record<string, unknown>, where: string): string {
  const value = stringField(entry, 'rollupVersion', where);
  if (!ROLLUP_VERSION_PATTERN.test(value)) {
    throw new Error(`${where}.rollupVersion is not a rollup version: ${JSON.stringify(value)}`);
  }
  return value;
}

function contractField(entry: Record<string, unknown>, name: string, where: string): Address {
  const address = addressField(entry, name, where);
  if (address === ZERO_ADDRESS) {
    throw new Error(`${where}.${name} is the zero address`);
  }
  return address;
}

function optionalContractField(entry: Record<string, unknown>, name: string, where: string): Address | undefined {
  return entry[name] === undefined ? undefined : contractField(entry, name, where);
}

function blankAddress(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function addressField(entry: Record<string, unknown>, name: string, where: string): Address {
  const value = stringField(entry, name, where);
  if (!isAddress(value, { strict: false })) {
    throw new Error(`${where}.${name} is not an address: ${JSON.stringify(value)}`);
  }
  return getAddress(value);
}

function stringField(entry: Record<string, unknown>, name: string, where: string): string {
  const value = entry[name];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${where}.${name} is missing: ${JSON.stringify(value)}`);
  }
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
