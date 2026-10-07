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
  };
}

function optionalBoolean(value: unknown, what: string): boolean {
  requireValue(value === undefined || typeof value === 'boolean', `${what} must be true or false`);
  return value === true;
}
