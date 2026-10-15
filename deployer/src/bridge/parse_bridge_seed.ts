import path from 'node:path';

import { record, requireValue, root, stringField } from '../lib/commands.js';
import { environmentName } from '../lib/environment.js';
import { sha256 } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';

const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;

export type BridgeSeed = {
  underlyingAddress: string;
  underlyingCodeHash: string;
  // The bridge factory whose PortalFactory deploys this bridge's Portal, and whose TeeRegistry the token trusts.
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
  withdrawalFee?: string;
  // Omitted in existing seeds; their published deployment bytes remain unchanged.
  withdrawalExecutor?: {
    kind: 'sky';
    dai: PinnedContract;
    usds: PinnedContract;
    sUsds: PinnedContract;
    daiUsds: PinnedContract;
    daiPortal: PinnedContract;
    fpcFunder: PinnedContract;
  };
};

export type PinnedContract = { address: string; codeHash: string };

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
  'withdrawalExecutor',
] satisfies (keyof BridgeSeed)[];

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

function skyExecutor(value: unknown): NonNullable<BridgeSeed['withdrawalExecutor']> {
  const executor = record(value, 'withdrawalExecutor');
  const fields = ['kind', 'dai', 'usds', 'sUsds', 'daiUsds', 'daiPortal', 'fpcFunder'];
  requireValue(
    Object.keys(executor).length === fields.length && fields.every(field => field in executor),
    'Sky withdrawalExecutor has missing or unexpected fields',
  );
  requireValue(executor.kind === 'sky', 'withdrawalExecutor.kind must be sky');
  return {
    kind: 'sky',
    dai: pinnedContract(executor.dai, 'withdrawalExecutor.dai'),
    usds: pinnedContract(executor.usds, 'withdrawalExecutor.usds'),
    sUsds: pinnedContract(executor.sUsds, 'withdrawalExecutor.sUsds'),
    daiUsds: pinnedContract(executor.daiUsds, 'withdrawalExecutor.daiUsds'),
    daiPortal: pinnedContract(executor.daiPortal, 'withdrawalExecutor.daiPortal'),
    fpcFunder: pinnedContract(executor.fpcFunder, 'withdrawalExecutor.fpcFunder'),
  };
}

// The environment's token: what users hold, deposit and are paid in, and the token the relayer takes its payout in.
// A plain bridge's token is its Portal's underlying. A Sky bridge holds sUSDS shares but its users and its executor
// deal in the pinned DAI, so the entry's `token` and the relayer's payout token are DAI.
export function environmentToken(seed: BridgeSeed): string {
  return seed.withdrawalExecutor?.dai.address ?? seed.underlyingAddress;
}

export function parseSeed(value: unknown): BridgeSeed {
  const seed = record(value, 'bridge seed');
  const unknown = Object.keys(seed).filter(key => !seedFields.includes(key));
  // The L1 and Registry belong to the environment, the rollup comes from the Registry, the TEE contracts and the
  // refund verifiers come from the bridge factory, and salts and the FPC beneficiary are derived.
  requireValue(unknown.length === 0, `bridge seed has fields it must not carry: ${unknown.join(', ')}`);
  requireValue(typeof seed.withdrawalSubsidyEnabled === 'boolean', 'invalid or missing withdrawalSubsidyEnabled');
  const enabled = seed.withdrawalSubsidyEnabled as boolean;
  const withdrawalExecutor = seed.withdrawalExecutor === undefined ? undefined : skyExecutor(seed.withdrawalExecutor);
  if (withdrawalExecutor) {
    requireValue(
      String(seed.underlyingAddress).toLowerCase() === withdrawalExecutor.sUsds.address.toLowerCase() &&
        String(seed.underlyingCodeHash).toLowerCase() === withdrawalExecutor.sUsds.codeHash.toLowerCase(),
      'Sky Portal underlying must match the pinned sUSDS contract',
    );
  }
  requireValue(
    (seed.withdrawalFee === undefined) === (withdrawalExecutor !== undefined),
    'a plain bridge seed needs a withdrawalFee, and a Sky seed has none',
  );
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
    ...(seed.withdrawalFee === undefined
      ? {}
      : { withdrawalFee: stringField(seed.withdrawalFee, 'withdrawalFee', decimal) }),
    ...(withdrawalExecutor === undefined ? {} : { withdrawalExecutor }),
  };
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
    Object.keys(document).length === 3 && 'deployment' in document && 'policies' in document && 'token' in document,
    'bridge seed document must contain deployment, policies, and token',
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
    'approximateMinProfit',
    'max',
    'minFee',
    'minCreditedAmount',
    'overheadGas',
  ]);
  requireValue(
    Object.values(deposits).every(value => BigInt(value) < 2n ** 128n),
    'deposit policy fields must fit uint128',
  );
  const pricing = policyFields(policies.pricing, 'policies.pricing', [
    'withdrawalSubsidyStartPriceWei',
    'refundSubsidyStartPriceWei',
    'maxSubsidyPerWithdrawal',
    'maxSubsidyPerRefund',
    'subsidyPerProverClaim',
  ]);
  requireValue(
    BigInt(deposits.approximateMinProfit!) <= BigInt(deposits.minFee!),
    'deposit minimum profit exceeds minimum fee',
  );
  return {
    deployment: parseSeed(document.deployment),
    policies: { deposits: deposits as BridgePolicies['deposits'], pricing: pricing as BridgePolicies['pricing'] },
    token: { name, symbol, decimals: token.decimals as number },
  };
}

// Published seed bytes contain only deployment inputs. Token metadata and policy stay in the checked-in document;
// the deployed token address is fixed in the bridge receipt.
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

// The checked-in seed of one bridge in one environment.
export function seedFile(environment: unknown, bridgeId: unknown): string {
  return path.join(
    seedsDirectory(),
    stringField(environment, 'environment', environmentName),
    'bridges',
    `${parseUnitId('bridge', bridgeId)}.json`,
  );
}
