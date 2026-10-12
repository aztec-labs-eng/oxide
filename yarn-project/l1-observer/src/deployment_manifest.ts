import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';
import { RegistrationControllerAbi } from '@oxide/l1-contracts/abis/RegistrationController.js';

import { type Address, type PublicClient, getAddress, isAddress } from 'viem';

const MANIFEST_SCHEMA_VERSION = '4';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const AZTEC_ADDRESS_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const ROLLUP_VERSION_PATTERN = /^[0-9]+$/;

const PROD_CHAIN_ID = '1';
const PROD_INTERNAL_TEST_LABELS_BEFORE_PUBLIC_V6 = new Set(['v1', 'v2', 'v3', 'v4', 'v5']);

export interface DeploymentManifest {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  deployments: Deployment[];
}

export interface Deployment {
  portal: Address;
  label: string;
  chainId: string;
  token: Address;
  sipaFactory: Address;
  accountFactory: Address;
  nameRegistry: Address;
  depositSubsidy: Address;
  withdrawalSubsidy: Address;
  proverSubsidy: Address;
  fpcFunder: Address;
  l2Token: string;
  rollupVersion: string;
  l2Broadcaster?: string;
  registrationController?: Address;
}

export type PortalTokens = Map<Address, Address>;

type DeploymentAddressField = {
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
  const deployments = document.deployments.flatMap((entry, index) =>
    isPreLaunchEntry(entry) ? [] : [parseDeployment(entry, `${url} deployments[${index}]`)],
  );
  if (deployments.length === 0) {
    throw new Error(`deployment env manifest ${url} lists only pre-launch deployments`);
  }
  assertUniqueEntries(url, deployments);
  const manifest: DeploymentManifest = { schemaVersion: MANIFEST_SCHEMA_VERSION, deployments };
  manifestChainId(manifest);
  return manifest;
}

function isPreLaunchEntry(entry: unknown): boolean {
  const { chainId, label } = asRecord(entry);
  return (
    chainId === PROD_CHAIN_ID && typeof label === 'string' && PROD_INTERNAL_TEST_LABELS_BEFORE_PUBLIC_V6.has(label)
  );
}

function assertUniqueEntries(url: string, deployments: Deployment[]): void {
  deployments.forEach((deployment, index) => {
    const earlier = deployments.slice(0, index);
    const samePortal = earlier.findIndex(other => other.portal.toLowerCase() === deployment.portal.toLowerCase());
    if (samePortal !== -1) {
      throw new Error(
        `deployment env manifest ${url} lists portal ${deployment.portal} twice: deployments[${samePortal}] (${earlier[samePortal].label}) and deployments[${index}] (${deployment.label})`,
      );
    }
  });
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

export function singleAddress(manifest: DeploymentManifest, field: DeploymentAddressField): Address {
  return agreedValue(manifest, field);
}

export function agreedToken(manifest: DeploymentManifest): Address {
  const tokens = [...new Set(manifest.deployments.map(deployment => deployment.token))];
  if (tokens.length !== 1) {
    throw new Error(
      `deployment env manifest entries name ${tokens.length} tokens (${tokens.join(', ')}) and none names a registration controller`,
    );
  }
  return tokens[0];
}

export async function readEnvironmentToken(
  client: Pick<PublicClient, 'readContract'>,
  manifest: DeploymentManifest,
): Promise<Address> {
  const controller = manifest.deployments
    .map(deployment => deployment.registrationController)
    .filter(address => address !== undefined)
    .at(-1);
  if (controller === undefined) {
    return agreedToken(manifest);
  }
  return getAddress(
    await client.readContract({ address: controller, abi: RegistrationControllerAbi, functionName: 'FEE_TOKEN' }),
  );
}

export function distinctAddresses(manifest: DeploymentManifest, field: DeploymentAddressField): Address[] {
  const addresses = new Set(manifest.deployments.map(deployment => deployment[field]));
  addresses.delete(ZERO_ADDRESS);
  return [...addresses];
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
    sipaFactory: contractField(entry, 'sipaFactory', where),
    accountFactory: contractField(entry, 'accountFactory', where),
    nameRegistry: contractField(entry, 'nameRegistry', where),
    depositSubsidy: blankAddress(entry.depositSubsidy) ? ZERO_ADDRESS : addressField(entry, 'depositSubsidy', where),
    withdrawalSubsidy: addressField(entry, 'withdrawalSubsidy', where),
    proverSubsidy:
      legacy && entry.proverSubsidy === undefined ? ZERO_ADDRESS : addressField(entry, 'proverSubsidy', where),
    fpcFunder: addressField(entry, 'fpcFunder', where),
    l2Token: aztecAddressField(entry, 'l2Token', where),
    rollupVersion: rollupVersionField(entry, where),
    l2Broadcaster: entry.l2Broadcaster === undefined ? undefined : aztecAddressField(entry, 'l2Broadcaster', where),
    registrationController: blankAddress(entry.registrationController)
      ? undefined
      : contractField(entry, 'registrationController', where),
  };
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
