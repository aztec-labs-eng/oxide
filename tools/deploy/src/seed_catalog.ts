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
  // Omitted in existing seeds; their published deployment bytes remain unchanged.
  withdrawalExecutor?: { kind: 'sky'; dai: PinnedContract; usds: PinnedContract; sUsds: PinnedContract;
    daiUsds: PinnedContract; daiPortal: PinnedContract; fpcFunder: PinnedContract };
};

type PinnedContract = { address: string; codeHash: string };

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

export type BridgeToken = { name: string; symbol: string; decimals: number };
export type BridgeSeedDocument = { deployment: BridgeSeed; policies: BridgePolicies; token: BridgeToken };

const seedFields: readonly string[] = ['underlyingAddress', 'underlyingCodeHash', 'subsidyOwner', 'rate',
  'globalLimit', 'fpcFundingCut', 'withdrawalSubsidyEnabled', 'withdrawalPriceFeedAddress',
  'withdrawalPriceFeedCodeHash', 'withdrawalExecutor'] satisfies (keyof BridgeSeed)[];

function pinnedContract(value: unknown, name: string): PinnedContract {
  const pin = record(value, name);
  requireValue(Object.keys(pin).length === 2 && 'address' in pin && 'codeHash' in pin,
    `${name} must contain address and codeHash`);
  return { address: stringField(pin.address, `${name}.address`, address),
    codeHash: stringField(pin.codeHash, `${name}.codeHash`, bytes32) };
}

function skyExecutor(value: unknown): NonNullable<BridgeSeed['withdrawalExecutor']> {
  const executor = record(value, 'withdrawalExecutor');
  const fields = ['kind', 'dai', 'usds', 'sUsds', 'daiUsds', 'daiPortal', 'fpcFunder'];
  requireValue(Object.keys(executor).length === fields.length && fields.every(field => field in executor),
    'Sky withdrawalExecutor has missing or unexpected fields');
  requireValue(executor.kind === 'sky', 'withdrawalExecutor.kind must be sky');
  return { kind: 'sky', dai: pinnedContract(executor.dai, 'withdrawalExecutor.dai'),
    usds: pinnedContract(executor.usds, 'withdrawalExecutor.usds'),
    sUsds: pinnedContract(executor.sUsds, 'withdrawalExecutor.sUsds'),
    daiUsds: pinnedContract(executor.daiUsds, 'withdrawalExecutor.daiUsds'),
    daiPortal: pinnedContract(executor.daiPortal, 'withdrawalExecutor.daiPortal'),
    fpcFunder: pinnedContract(executor.fpcFunder, 'withdrawalExecutor.fpcFunder') };
}

export function parseSeed(value: unknown): BridgeSeed {
  const seed = record(value, 'bridge seed');
  const unknown = Object.keys(seed).filter(key => !seedFields.includes(key));
  // Chain fields belong to the environment, and salts and the FPC beneficiary are derived.
  requireValue(unknown.length === 0, `bridge seed has fields it must not carry: ${unknown.join(', ')}`);
  requireValue(typeof seed.withdrawalSubsidyEnabled === 'boolean', 'invalid or missing withdrawalSubsidyEnabled');
  const enabled = seed.withdrawalSubsidyEnabled as boolean;
  const withdrawalExecutor = seed.withdrawalExecutor === undefined ? undefined : skyExecutor(seed.withdrawalExecutor);
  requireValue(enabled || (seed.withdrawalPriceFeedAddress === null && seed.withdrawalPriceFeedCodeHash === null),
    'withdrawal price feed fields must be null when the withdrawal subsidy is disabled');
  requireValue(withdrawalExecutor === undefined || seed.fpcFundingCut === '0',
    'Sky Portal must have a zero FPC funding cut');
  if (withdrawalExecutor) {
    requireValue(String(seed.underlyingAddress).toLowerCase() === withdrawalExecutor.sUsds.address.toLowerCase() &&
      String(seed.underlyingCodeHash).toLowerCase() === withdrawalExecutor.sUsds.codeHash.toLowerCase(),
    'Sky Portal underlying must match the pinned sUSDS contract');
  }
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
    ...(withdrawalExecutor === undefined ? {} : { withdrawalExecutor }),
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
  requireValue(Object.keys(document).length === 3 && 'deployment' in document && 'policies' in document &&
    'token' in document, 'bridge seed document must contain deployment, policies, and token');
  const token = record(document.token, 'bridge token');
  requireValue(Object.keys(token).length === 3 && ['name', 'symbol', 'decimals'].every(field => field in token),
    'bridge token must contain name, symbol, and decimals');
  const name = stringField(token.name, 'bridge token name');
  const symbol = stringField(token.symbol, 'bridge token symbol');
  requireValue(!name.startsWith('PENDING_') && Buffer.byteLength(name, 'utf8') <= 31,
    'bridge token name must be reviewed and fit in 31 bytes');
  requireValue(!symbol.startsWith('PENDING_') && Buffer.byteLength(symbol, 'utf8') <= 31,
    'bridge token symbol must be reviewed and fit in 31 bytes');
  requireValue(Number.isInteger(token.decimals) && (token.decimals as number) >= 0 && (token.decimals as number) <= 255,
    'bridge token decimals must be an integer from 0 to 255');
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
    policies: { deposits: deposits as BridgePolicies['deposits'], pricing: pricing as BridgePolicies['pricing'] },
    token: { name, symbol, decimals: token.decimals as number } };
}

// Published seed bytes contain only deployment inputs. Token metadata and policy stay in the checked-in document;
// the deployed token address is fixed in the core receipt.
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
