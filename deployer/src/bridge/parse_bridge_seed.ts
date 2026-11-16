import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parseJson, record, requireValue, root, stringField } from '../lib/commands.js';
import { environmentName } from '../lib/environment.js';
import { seedName } from '../lib/seed_name.js';
import { sha256 } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';

const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;

export type BridgeSeed = {
  underlyingAddress: string;
  underlyingCodeHash: string;
  // The bridge factory whose PortalFactory deploys this bridge's Portal, and whose TeeRegistry the token trusts. The
  // checked-in seed does not name it: the run gives it, and the published seed contains it.
  bridgeFactory: string;
  // The L2 this bridge serves: a rollup version the environment's Aztec Registry knows. It must be the bridge
  // factory's rollup version.
  rollupVersion: string;
  // The Portal caps: the largest amount of one deposit or withdrawal, the rate at which the limit refills, and the
  // limit. The transaction cap is also the L2 token's largest note.
  txAmountCap: string;
  rate: string;
  globalLimit: string;
  // The withdrawal executor always creates its withdrawal subsidy. When this is false, deploy_bridge leaves the
  // subsidy's flow pricing at zero, so the subsidy pays nothing.
  withdrawalSubsidyEnabled: boolean;
  // The ETH/USD feed of the withdrawal subsidy. The chain ID 1 DAI FPC funder also uses it.
  withdrawalPriceFeedAddress: string;
  withdrawalPriceFeedCodeHash: string;
  // The fee, in token base units, that the plain withdrawal executor takes from each withdrawal.
  withdrawalFee: string;
};

export type BridgePolicies = {
  deposits: {
    targetRelayerProfit: string;
    maxSubsidyPerOperation: string;
    minCreditedAmount: string;
  };
  pricing: {
    withdrawalSubsidyStartPriceWei: string;
    stablecoinWithdrawalSubsidyStartPriceWei: string;
    refundSubsidyStartPriceWei: string;
    maxSubsidyPerWithdrawal: string;
    maxSubsidyPerStablecoinWithdrawal: string;
    maxSubsidyPerRefund: string;
    subsidyPerProverClaim: string;
  };
};

export type BridgeToken = { name: string; symbol: string; decimals: number };
// The ClaimFPC that the bridge's FPC funder pays Fee Juice to: the inputs of its L2 address. The wallet team deploys
// it, so the bridge only derives the address.
export type BridgeClaimFpc = { classId: string; salt: string; passwordHash: string };
export type BridgeSeedDocument = {
  deployment: BridgeSeed;
  policies: BridgePolicies;
  token: BridgeToken;
  claimFpc: BridgeClaimFpc;
};
// The seed file of a bridge: its seed document without the bridge factory.
export type BridgeSeedFile = Omit<BridgeSeedDocument, 'deployment'> & {
  deployment: Omit<BridgeSeed, 'bridgeFactory'>;
};

const seedFields: readonly string[] = [
  'underlyingAddress',
  'underlyingCodeHash',
  'bridgeFactory',
  'rollupVersion',
  'txAmountCap',
  'rate',
  'globalLimit',
  'withdrawalSubsidyEnabled',
  'withdrawalPriceFeedAddress',
  'withdrawalPriceFeedCodeHash',
  'withdrawalFee',
] satisfies (keyof BridgeSeed)[];

export type PinnedContract = { address: string; codeHash: string };

export function pinnedContract(value: unknown, name: string): PinnedContract {
  const pin = record(value, name);
  requireValue(
    Object.keys(pin).length === 2 && 'address' in pin && 'codeHash' in pin,
    `${name} must contain address and codeHash`,
  );
  return {
    address: stringField(pin.address, `${name}.address`, address),
    codeHash: stringField(pin.codeHash, `${name}.codeHash`, bytes32),
  };
}

export function parseSeed(value: unknown): BridgeSeed {
  const seed = record(value, 'bridge seed');
  const unknown = Object.keys(seed).filter(key => !seedFields.includes(key));
  // The L1 and Registry belong to the environment, the rollup comes from the Registry, the TEE contracts and the
  // refund verifiers come from the bridge factory, salts are derived, and the ClaimFPC has its own section.
  requireValue(unknown.length === 0, `bridge seed has fields it must not carry: ${unknown.join(', ')}`);
  requireValue(typeof seed.withdrawalSubsidyEnabled === 'boolean', 'invalid or missing withdrawalSubsidyEnabled');
  const enabled = seed.withdrawalSubsidyEnabled as boolean;
  const txAmountCap = stringField(seed.txAmountCap, 'txAmountCap', decimal);
  requireValue(BigInt(txAmountCap) > 0n && BigInt(txAmountCap) < 2n ** 128n, 'txAmountCap must be a nonzero uint128');
  return {
    underlyingAddress: stringField(seed.underlyingAddress, 'underlyingAddress', address),
    underlyingCodeHash: stringField(seed.underlyingCodeHash, 'underlyingCodeHash', bytes32),
    bridgeFactory: parseUnitId('bridgeFactory', seed.bridgeFactory, 'bridgeFactory'),
    rollupVersion: stringField(seed.rollupVersion, 'rollupVersion', decimal),
    txAmountCap,
    rate: stringField(seed.rate, 'rate', decimal),
    globalLimit: stringField(seed.globalLimit, 'globalLimit', decimal),
    withdrawalSubsidyEnabled: enabled,
    // The withdrawal executor's constructor creates a subsidy that needs a feed with code.
    withdrawalPriceFeedAddress: stringField(seed.withdrawalPriceFeedAddress, 'withdrawalPriceFeedAddress', address),
    withdrawalPriceFeedCodeHash: stringField(seed.withdrawalPriceFeedCodeHash, 'withdrawalPriceFeedCodeHash', bytes32),
    withdrawalFee: stringField(seed.withdrawalFee, 'withdrawalFee', decimal),
  };
}

export function parseClaimFpc(value: unknown): BridgeClaimFpc {
  const claimFpc = record(value, 'claimFpc');
  const fields = ['classId', 'salt', 'passwordHash'];
  requireValue(
    Object.keys(claimFpc).length === fields.length && fields.every(field => field in claimFpc),
    'claimFpc must contain only classId, salt, and passwordHash',
  );
  const [classId, salt, passwordHash] = fields.map(field =>
    stringField(claimFpc[field], `claimFpc.${field}`, bytes32).toLowerCase(),
  );
  requireValue(!/^0x0{64}$/.test(classId!), 'claimFpc.classId must be nonzero');
  return { classId: classId!, salt: salt!, passwordHash: passwordHash! };
}

function policyFields(value: unknown, name: string, fields: readonly string[]): Record<string, string> {
  const policy = record(value, name);
  requireValue(
    Object.keys(policy).length === fields.length && fields.every(field => field in policy),
    `${name} has missing or unexpected fields`,
  );
  return Object.fromEntries(fields.map(field => [field, stringField(policy[field], `${name}.${field}`, decimal)]));
}

export function parseSeedDocument(value: unknown): BridgeSeedDocument {
  const document = record(value, 'bridge seed document');
  requireValue(
    Object.keys(document).length === 4 &&
      ['deployment', 'policies', 'token', 'claimFpc'].every(section => section in document),
    'bridge seed document must contain deployment, policies, token, and claimFpc',
  );
  const token = record(document.token, 'bridge token');
  requireValue(
    Object.keys(token).length === 3 && ['name', 'symbol', 'decimals'].every(field => field in token),
    'bridge token must contain name, symbol, and decimals',
  );
  const name = stringField(token.name, 'bridge token name');
  const symbol = stringField(token.symbol, 'bridge token symbol');
  requireValue(
    !name.startsWith('PENDING_') && Buffer.byteLength(name, 'utf8') <= 31,
    'bridge token name must be reviewed and fit in 31 bytes',
  );
  requireValue(
    !symbol.startsWith('PENDING_') && Buffer.byteLength(symbol, 'utf8') <= 31,
    'bridge token symbol must be reviewed and fit in 31 bytes',
  );
  requireValue(
    Number.isInteger(token.decimals) && (token.decimals as number) >= 0 && (token.decimals as number) <= 255,
    'bridge token decimals must be an integer from 0 to 255',
  );
  const policies = record(document.policies, 'policies');
  requireValue(
    Object.keys(policies).length === 2 && 'deposits' in policies && 'pricing' in policies,
    'policies must contain only deposits and pricing',
  );
  const deposits = policyFields(policies.deposits, 'policies.deposits', [
    'targetRelayerProfit',
    'maxSubsidyPerOperation',
    'minCreditedAmount',
  ]);
  requireValue(
    Object.values(deposits).every(value => BigInt(value) < 2n ** 128n),
    'deposit policy fields must fit uint128',
  );
  const pricing = policyFields(policies.pricing, 'policies.pricing', [
    'withdrawalSubsidyStartPriceWei',
    'stablecoinWithdrawalSubsidyStartPriceWei',
    'refundSubsidyStartPriceWei',
    'maxSubsidyPerWithdrawal',
    'maxSubsidyPerStablecoinWithdrawal',
    'maxSubsidyPerRefund',
    'subsidyPerProverClaim',
  ]);
  return {
    deployment: parseSeed(document.deployment),
    policies: { deposits: deposits as BridgePolicies['deposits'], pricing: pricing as BridgePolicies['pricing'] },
    token: { name, symbol, decimals: token.decimals as number },
    claimFpc: parseClaimFpc(document.claimFpc),
  };
}

// Published seed bytes contain only deployment inputs. Token metadata, policy and the ClaimFPC stay in the checked-in
// document; the deployed token address is fixed in the bridge receipt.
export function deploymentSeedBytes(document: BridgeSeedDocument): Buffer {
  return Buffer.from(`${JSON.stringify(document.deployment, null, 2)}\n`);
}

export function deploymentSeedSha256(document: BridgeSeedDocument): string {
  return sha256(deploymentSeedBytes(document));
}

// The directory of the checked-in seeds. Only tests set OXIDE_SEEDS_DIR, to read seeds from a temporary directory
// and not write into the source tree.
export function seedsDirectory(): string {
  return process.env.OXIDE_SEEDS_DIR || path.join(root, 'environments/deployments/seeds');
}

// The path of the seed file of one bridge in one environment.
function seedPath(environment: unknown, bridgeId: unknown): string {
  return path.join(
    seedsDirectory(),
    stringField(environment, 'environment', environmentName),
    'bridges',
    `${seedName(environment, parseUnitId('bridge', bridgeId))}.json`,
  );
}

// The seed file of one bridge.
export function readSeedFile(environment: unknown, bridgeId: unknown): BridgeSeedFile {
  return parseSeedFile(parseJson(readFileSync(seedPath(environment, bridgeId)), 'bridge seed'));
}

// A bridge seed file. It must not name a bridge factory: the run gives the factory.
export function parseSeedFile(value: unknown): BridgeSeedFile {
  const document = record(value, 'bridge seed');
  const deployment = record(document.deployment, 'bridge seed deployment');
  requireValue(
    !('bridgeFactory' in deployment),
    'a bridge seed file must not name its bridge factory; the run gives it',
  );
  // Parse with a stand-in factory, so that the checks stay those of a published seed, then drop it.
  const { deployment: parsed, ...rest } = parseSeedDocument({
    ...document,
    deployment: { ...deployment, bridgeFactory: 'bfc-stand-in' },
  });
  const { bridgeFactory: _factory, ...withoutFactory } = parsed;
  return { ...rest, deployment: withoutFactory };
}

// The seed document of a bridge of `bridgeFactory`. Its deployment section, which the catalog publishes, has the same
// fields in the same order as a seed that names its factory.
export function withBridgeFactory(seed: BridgeSeedFile, bridgeFactory: string): BridgeSeedDocument {
  return parseSeedDocument({ ...seed, deployment: { ...seed.deployment, bridgeFactory } });
}

// The seed document that a bridge of `bridgeFactory` deploys from its seed file.
export function readSeedDocument(environment: unknown, bridgeId: unknown, bridgeFactory: string): BridgeSeedDocument {
  return withBridgeFactory(readSeedFile(environment, bridgeId), bridgeFactory);
}
