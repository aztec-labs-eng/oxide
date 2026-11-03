import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parseJson, record, requireValue, root, stringField } from './commands.js';

// The chain an environment deploys to: one L1 and the Aztec Registry on it. Receipts record the L1 they were deployed
// against, and every stage checks it with requireL1Chain. Each bridge chooses its L2, a rollup version the Registry
// knows; units that work together check that they share it with requireSameL2.
export type ChainIdentity = {
  chainId: number;
  genesisHash: string;
  registryAddress: string;
  registryCodeHash: string;
};

export type L2Identity = { rollupVersion: string; rollup: string };

export const rollupVersionPattern = /^(0|[1-9][0-9]*)$/;

// The host shape of the environment's TEE fleets. A field the profile leaves out keeps the default of the
// infra/tee/releases root, so profiles without `teeFleet` plan exactly as before.
export type TeeFleetShape = {
  instanceType?: string;
  hosts?: number;
  maxHosts?: number;
  enclaveCpuCount?: number;
  enclaveMemoryMiB?: number;
};

// The capacity of the environment's resolver gateways. reservedConcurrency is required; another field the profile
// leaves out keeps the default of the infra/resolver roots. The Lambda gets the concurrency fields and the API stage
// gets the throttle fields.
export type ResolverGatewayCapacity = {
  reservedConcurrency: number;
  provisionedConcurrency?: number;
  apiRateLimit?: number;
  apiBurstLimit?: number;
};

export type DeployEnvironment = {
  name: string;
  accountId: string;
  region: string;
  hostedZoneId: string;
  domain: string;
  ssmRoot: string;
  catalogPrefix: string;
  chain: ChainIdentity;
  // Relayers may execute operations that pay less than their gas cost. Only test environments set it.
  allowUnprofitableRelayer: boolean;
  // An accounts seed may adopt contracts that an earlier pipeline deployed. Only environments that have such contracts
  // set it.
  allowAccountsAdoption: boolean;
  teeFleet: TeeFleetShape;
};

// A 2-16 character lowercase DNS label. Terraform and shell carry literal copies, kept in step by test_unit_id.
export const environmentName = /^[a-z][a-z0-9-]{0,14}[a-z0-9]$/;

const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;

function environmentFacts(environment: string): Record<string, unknown> {
  const file = `environments/profiles/${environment}.json`;
  return record(parseJson(readFileSync(path.join(root, file)), file), `environment ${environment} in ${file}`);
}

// The chain identity checked in for one environment.
export function environmentChain(name: unknown): ChainIdentity {
  const environment = stringField(name, 'environment', environmentName);
  const chain = record(environmentFacts(environment).chain, `${environment} chain`);
  requireValue(Number.isSafeInteger(chain.chainId) && (chain.chainId as number) > 0, `${environment} chain ID`);
  return {
    chainId: chain.chainId as number,
    genesisHash: stringField(chain.genesisHash, `${environment} genesis hash`, bytes32),
    registryAddress: stringField(chain.registryAddress, `${environment} Registry`, address),
    registryCodeHash: stringField(chain.registryCodeHash, `${environment} Registry code hash`, bytes32),
  };
}

// Fails unless a receipt's recorded L1 (l1ChainId, l1GenesisHash) is the environment's, and it names an L2.
export function requireL1Chain(
  chain: ChainIdentity,
  receipt: { l1ChainId?: unknown; l1GenesisHash?: unknown; rollupVersion?: unknown; rollup?: unknown },
  message: string,
): void {
  requireValue(
    receipt.l1ChainId === chain.chainId &&
      String(receipt.l1GenesisHash).toLowerCase() === chain.genesisHash.toLowerCase() &&
      typeof receipt.rollupVersion === 'string' &&
      rollupVersionPattern.test(receipt.rollupVersion) &&
      typeof receipt.rollup === 'string' &&
      address.test(receipt.rollup),
    message,
  );
}

// Fails unless two receipts are on the same L2.
export function requireSameL2(a: Partial<L2Identity>, b: Partial<L2Identity>, message: string): void {
  requireValue(
    a.rollupVersion !== undefined &&
      a.rollupVersion === b.rollupVersion &&
      String(a.rollup).toLowerCase() === String(b.rollup).toLowerCase(),
    message,
  );
}

// The one way deployment commands learn their environment: TARGET_ENVIRONMENT, resolved against
// the facts in environments/profiles/<environment>.json. There is no default.
export function deployEnvironment(name: unknown = process.env.TARGET_ENVIRONMENT): DeployEnvironment {
  const environment = stringField(name, 'TARGET_ENVIRONMENT', environmentName);
  const facts = environmentFacts(environment);
  const region = stringField(facts.region, `${environment} region`, /^[a-z]{2}-[a-z]+-[0-9]$/);
  requireValue(
    !process.env.AWS_REGION || process.env.AWS_REGION === region,
    `AWS_REGION differs from the ${environment} region ${region}`,
  );
  return {
    name: environment,
    region,
    accountId: stringField(facts.accountId, `${environment} accountId`, /^[0-9]{12}$/),
    hostedZoneId: stringField(facts.hostedZoneId, `${environment} hostedZoneId`, /^Z[A-Z0-9]+$/),
    domain: stringField(facts.domain, `${environment} domain`, /^[a-z0-9][a-z0-9.-]+$/),
    ssmRoot: stringField(facts.ssmRoot, `${environment} SSM root`, /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/),
    catalogPrefix: stringField(facts.catalogPrefix, `${environment} catalog prefix`, /^[A-Za-z0-9/._-]+\/$/),
    chain: environmentChain(environment),
    allowUnprofitableRelayer: optionalBoolean(facts.allowUnprofitableRelayer, `${environment} allowUnprofitableRelayer`),
    allowAccountsAdoption: accountsAdoptionAllowed(environment),
    teeFleet: parseTeeFleet(facts.teeFleet, `${environment} teeFleet`),
  };
}

// Whether an accounts seed of the environment may adopt existing contracts. It reads only the profile, so the names
// stages can check it without the AWS settings that deployEnvironment checks.
export function accountsAdoptionAllowed(name: unknown): boolean {
  const environment = stringField(name, 'environment', environmentName);
  return optionalBoolean(environmentFacts(environment).allowAccountsAdoption, `${environment} allowAccountsAdoption`);
}

// Whether the hashed IDs of one seed share its seed file (seed_name.ts). It reads only the profile.
export function sharedSeeds(name: unknown): boolean {
  const environment = stringField(name, 'environment', environmentName);
  return optionalBoolean(environmentFacts(environment).sharedSeeds, `${environment} sharedSeeds`);
}

// Minimums match the releases root's validations; an unknown field is refused rather than silently defaulted.
const teeFleetCounts = { hosts: 1, maxHosts: 1, enclaveCpuCount: 2, enclaveMemoryMiB: 512 } as const;

export function parseTeeFleet(value: unknown, what: string): TeeFleetShape {
  if (value === undefined) return {};
  const facts = record(value, what);
  const unknown = Object.keys(facts).filter(key => key !== 'instanceType' && !(key in teeFleetCounts));
  requireValue(unknown.length === 0, `${what} has unknown fields: ${unknown.join(', ')}`);
  const shape: TeeFleetShape = {};
  if (facts.instanceType !== undefined) {
    shape.instanceType = stringField(facts.instanceType, `${what} instanceType`, /^[a-z][a-z0-9-]*\.[a-z0-9]+$/);
  }
  for (const [name, minimum] of Object.entries(teeFleetCounts) as [keyof typeof teeFleetCounts, number][]) {
    const count = facts[name];
    if (count === undefined) continue;
    requireValue(
      Number.isSafeInteger(count) && (count as number) >= minimum,
      `${what} ${name} must be a whole number of at least ${minimum}`,
    );
    shape[name] = count as number;
  }
  requireValue(
    shape.maxHosts === undefined || shape.maxHosts >= (shape.hosts ?? 1),
    `${what} maxHosts must be at least hosts`,
  );
  return shape;
}

// The defaults of the infra/resolver roots: gateway_provisioned_concurrency, api_rate_limit and api_burst_limit.
export const resolverGatewayDefaults = {
  provisionedConcurrency: 0,
  apiRateLimit: 25,
  apiBurstLimit: 50,
} as const;

// The longest time that one resolve holds a gateway execution, with a cold start.
export const resolverGatewayWorstResolveSeconds = 10;

const resolverGatewayMinimums = {
  reservedConcurrency: 1,
  provisionedConcurrency: 0,
  apiRateLimit: 1,
  apiBurstLimit: 1,
} as const;

// An environment that runs a resolver operator sets resolverGateway. It must admit no more resolves at the API than
// the gateway can run at the same time. Otherwise the excess gets Lambda throttle 503s instead of 429s from the API.
export function parseResolverGateway(value: unknown, what: string): ResolverGatewayCapacity {
  const facts = record(value, what);
  const unknown = Object.keys(facts).filter(key => !(key in resolverGatewayMinimums));
  requireValue(unknown.length === 0, `${what} has unknown fields: ${unknown.join(', ')}`);
  const capacity: Partial<ResolverGatewayCapacity> = {};
  for (const [name, minimum] of Object.entries(resolverGatewayMinimums) as [keyof ResolverGatewayCapacity, number][]) {
    const count = facts[name];
    if (count === undefined && name in resolverGatewayDefaults) continue;
    requireValue(
      Number.isSafeInteger(count) && (count as number) >= minimum,
      `${what} ${name} must be a whole number of at least ${minimum}`,
    );
    capacity[name] = count as number;
  }
  const effective = { ...resolverGatewayDefaults, ...(capacity as ResolverGatewayCapacity) };
  requireValue(
    effective.provisionedConcurrency <= effective.reservedConcurrency,
    `${what} provisionedConcurrency must be at most reservedConcurrency`,
  );
  const { apiRateLimit: rate, apiBurstLimit: burst, reservedConcurrency: reserved } = effective;
  const worst = resolverGatewayWorstResolveSeconds;
  const admitted = rate * worst + burst;
  requireValue(
    admitted <= reserved,
    `${what} admits ${rate}/s × ${worst}s + ${burst} burst = ${admitted} concurrent resolves, ` +
      `more than reservedConcurrency ${reserved}`,
  );
  return capacity as ResolverGatewayCapacity;
}

// The resolver gateway capacity of the environment. It reads only the profile.
export function resolverGatewayCapacity(name: unknown): ResolverGatewayCapacity {
  const environment = stringField(name, 'environment', environmentName);
  return parseResolverGateway(environmentFacts(environment).resolverGateway, `${environment} resolverGateway`);
}

function optionalBoolean(value: unknown, what: string): boolean {
  requireValue(value === undefined || typeof value === 'boolean', `${what} must be true or false`);
  return value === true;
}
