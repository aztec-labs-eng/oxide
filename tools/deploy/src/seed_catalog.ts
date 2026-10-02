import { readFileSync } from 'node:fs';
import path from 'node:path';
import { catalogPath, publishCatalogBytes, sha256 } from './catalog.js';
import { parseJson, record, requireValue, root, stringField } from './lib/commands.js';
import { deployEnvironment, environmentName } from './lib/environment.js';
import { parseUnitId } from './lib/unit_id.js';

const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;

// A bridge seed: what one bridge is deployed with on top of its environment's chain. The checked-in file is
// deployments/seeds/<environment>/<bridge ID>.json, so the path carries the bridge identity.
export type BridgeSeed = {
  underlyingAddress: string;
  underlyingCodeHash: string;
  subsidyOwner: string;
  rate: string;
  globalLimit: string;
  fpcFundingCut: string;
  withdrawalSubsidyEnabled: boolean;
  withdrawalPriceFeedAddress: string | null;
  withdrawalPriceFeedCodeHash: string | null;
};

export type BridgePolicies = {
  deposits: {
    approximateMinProfit: string;
    max: string;
    minFee: string;
    minCreditedAmount: string;
    overheadGas: string;
  };
  pricing: {
    withdrawalSubsidyStartPriceWei: string;
    refundSubsidyStartPriceWei: string;
    maxSubsidyPerWithdrawal: string;
    maxSubsidyPerRefund: string;
    subsidyPerProverClaim: string;
  };
};

export type BridgeSeedDocument = { deployment: BridgeSeed; policies: BridgePolicies };

const seedFields: readonly string[] = ['underlyingAddress', 'underlyingCodeHash', 'subsidyOwner', 'rate',
  'globalLimit', 'fpcFundingCut', 'withdrawalSubsidyEnabled', 'withdrawalPriceFeedAddress',
  'withdrawalPriceFeedCodeHash'] satisfies (keyof BridgeSeed)[];

export function parseSeed(value: unknown): BridgeSeed {
  const seed = record(value, 'bridge seed');
  const unknown = Object.keys(seed).filter(key => !seedFields.includes(key));
  // Chain fields belong to the environment, and salts and the FPC beneficiary are derived.
  requireValue(unknown.length === 0, `bridge seed has fields it must not carry: ${unknown.join(', ')}`);
  requireValue(typeof seed.withdrawalSubsidyEnabled === 'boolean', 'invalid or missing withdrawalSubsidyEnabled');
  const enabled = seed.withdrawalSubsidyEnabled as boolean;
  requireValue(enabled || (seed.withdrawalPriceFeedAddress === null && seed.withdrawalPriceFeedCodeHash === null),
    'withdrawal price feed fields must be null when the withdrawal subsidy is disabled');
  return {
    underlyingAddress: stringField(seed.underlyingAddress, 'underlyingAddress', address),
    underlyingCodeHash: stringField(seed.underlyingCodeHash, 'underlyingCodeHash', bytes32),
    subsidyOwner: stringField(seed.subsidyOwner, 'subsidyOwner', address),
    rate: stringField(seed.rate, 'rate', decimal),
    globalLimit: stringField(seed.globalLimit, 'globalLimit', decimal),
    fpcFundingCut: stringField(seed.fpcFundingCut, 'fpcFundingCut', decimal),
    withdrawalSubsidyEnabled: enabled,
    withdrawalPriceFeedAddress: enabled ?
      stringField(seed.withdrawalPriceFeedAddress, 'withdrawalPriceFeedAddress', address) : null,
    withdrawalPriceFeedCodeHash: enabled ?
      stringField(seed.withdrawalPriceFeedCodeHash, 'withdrawalPriceFeedCodeHash', bytes32) : null,
  };
}

function policyFields(value: unknown, name: string, fields: readonly string[]): Record<string, string> {
  const policy = record(value, name);
  requireValue(Object.keys(policy).length === fields.length && fields.every(field => field in policy),
    `${name} has missing or unexpected fields`);
  return Object.fromEntries(fields.map(field => [field, stringField(policy[field], `${name}.${field}`, decimal)]));
}

export function parseSeedDocument(value: unknown): BridgeSeedDocument {
  const document = record(value, 'bridge seed document');
  requireValue(Object.keys(document).length === 2 && 'deployment' in document && 'policies' in document,
    'bridge seed document must contain only deployment and policies');
  const policies = record(document.policies, 'policies');
  requireValue(Object.keys(policies).length === 2 && 'deposits' in policies && 'pricing' in policies,
    'policies must contain only deposits and pricing');
  const deposits = policyFields(policies.deposits, 'policies.deposits',
    ['approximateMinProfit', 'max', 'minFee', 'minCreditedAmount', 'overheadGas']);
  requireValue(Object.values(deposits).every(value => BigInt(value) < 2n ** 128n),
    'deposit policy fields must fit uint128');
  const pricing = policyFields(policies.pricing, 'policies.pricing',
    ['withdrawalSubsidyStartPriceWei', 'refundSubsidyStartPriceWei', 'maxSubsidyPerWithdrawal',
      'maxSubsidyPerRefund', 'subsidyPerProverClaim']);
  requireValue(BigInt(deposits.approximateMinProfit!) <= BigInt(deposits.minFee!),
    'deposit minimum profit exceeds minimum fee');
  return { deployment: parseSeed(document.deployment),
    policies: { deposits: deposits as BridgePolicies['deposits'], pricing: pricing as BridgePolicies['pricing'] } };
}

// The published seed and bridge identity contain only deployment inputs. Policies can change without changing them.
export function deploymentSeedBytes(document: BridgeSeedDocument): Buffer {
  return Buffer.from(`${JSON.stringify(document.deployment, null, 2)}\n`);
}

export function deploymentSeedSha256(document: BridgeSeedDocument): string {
  return sha256(deploymentSeedBytes(document));
}

// The checked-in seed of one bridge in one environment.
export function seedFile(environment: unknown, bridgeId: unknown): string {
  return path.join(root, 'deployments/seeds', stringField(environment, 'environment', environmentName),
    `${parseUnitId('bridge', bridgeId)}.json`);
}

export function publishSeed(args: string[]): void {
  const [bridgeId, bucket, expectedHash, ...extra] = args;
  requireValue(bridgeId && bucket && expectedHash && extra.length === 0,
    'usage: publish_seed BRIDGE_ID BUCKET SHA256');
  const environment = deployEnvironment().name;
  const file = seedFile(environment, bridgeId);
  const document = parseSeedDocument(parseJson(readFileSync(file), 'bridge seed'));
  requireValue(deploymentSeedSha256(document) === expectedHash, 'deployment seed changed since core preparation');
  const ref = publishCatalogBytes(bucket,
    catalogPath(environment, `deployments/seeds/${bridgeId}`), deploymentSeedBytes(document),
    digest => `${digest}.json`);
  console.log(JSON.stringify(ref, null, 2));
}
