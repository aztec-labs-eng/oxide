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

// The fields of every bridge seed.
type CommonSeed = {
  underlyingAddress: string;
  underlyingCodeHash: string;
  // The bridge factory whose TeeRegistry and refund verifiers the Portal binds, and whose TeeRegistry the token trusts.
  // The checked-in seed does not name it: the run gives it, and the published seed contains it.
  bridgeFactory: string;
  // The L2 this bridge serves: a rollup version the environment's Aztec Registry knows. It must be the bridge
  // factory's rollup version.
  rollupVersion: string;
  // The largest amount of one deposit or withdrawal. It is also the L2 token's largest note.
  txAmountCap: string;
};

// A bridge whose Portal comes from the PortalFactory of its bridge factory. The Portal caps also have the rate at which
// the limit refills, and the limit.
export type PlainBridgeSeed = CommonSeed & { rate: string; globalLimit: string } & Partial<GadgetFields>;

// A bridge whose Portal takes a deposit only after an authorization from its DepositAuth on the L2. Its Portal comes from
// the VerifiedPortalFactory of its bridge factory, on the TeeRegistry and the refund verifiers of that bridge factory.
export type VerifiedBridgeSeed = CommonSeed & { verification: VerificationSeed };

export type BridgeSeed = PlainBridgeSeed | VerifiedBridgeSeed;

// The L2 contracts of a verified bridge. The bridge run deploys a ZkPassportCredentials contract with one policy, and a
// DepositAuth contract with one tier: a credential of that policy. The tier's limit at the Portal is the largest amount
// of one authorization.
export type VerificationSeed = {
  // The proofs that the ZkPassportCredentials contract accepts.
  service: {
    // The hostname that the wallet's zkPassport requests come from, in lowercase, such as zk.money.
    domain: string;
    // Also accept proofs of zkPassport's mock documents. Only a test environment sets it.
    devMode: boolean;
  };
  policy: {
    // How long a credential lasts, in seconds.
    duration: string;
    // The rule of one account per passport.
    enforceUniqueness: boolean;
    // How long a passport stays with one account, in seconds. 0 never ends.
    bindingPeriod: string;
    // Policies that share the namespace and the binding period share the rule of one account per passport.
    identityNamespace: string;
    // ISO alpha-3 codes of the countries whose passports get no credential, in ascending order.
    excludedCountries: string[];
  };
  depositLimit: string;
};

export function isVerifiedSeed(seed: BridgeSeed): seed is VerifiedBridgeSeed {
  return 'verification' in seed;
}

// The seed of a bridge whose Portal comes from its bridge factory's PortalFactory, or an error.
export function plainSeed(seed: BridgeSeed, what = 'bridge'): PlainBridgeSeed {
  requireValue(!isVerifiedSeed(seed), `${what} is a verified bridge`);
  return seed;
}

// The fields of a seed from before the split that configured the gadgets of the bridge: the withdrawal executors, their
// subsidies and the FPC funder. zk.money deploys the gadgets now, and Oxide does not read these fields. A seed keeps
// them in their place, so that its published bytes, and the seed hash that is fixed for its bridge, do not change.
type GadgetFields = {
  withdrawalSubsidyEnabled: boolean;
  withdrawalPriceFeedAddress: string;
  withdrawalPriceFeedCodeHash: string;
  withdrawalFee: string;
};

// The policies of a bridge that Oxide reads: the subsidy that its ProverSubsidy pays for each prover claim. A seed
// document can have other policies, which Oxide does not read.
export type BridgePolicies = { pricing: { subsidyPerProverClaim: string } };

export type BridgeToken = { name: string; symbol: string; decimals: number };
export type BridgeSeedDocument = {
  deployment: BridgeSeed;
  policies: BridgePolicies;
  token: BridgeToken;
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
  'verification',
  'withdrawalSubsidyEnabled',
  'withdrawalPriceFeedAddress',
  'withdrawalPriceFeedCodeHash',
  'withdrawalFee',
] satisfies (keyof PlainBridgeSeed | keyof VerifiedBridgeSeed)[];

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

// The gadget fields that a seed has, each in the form it had before the split.
function gadgetFields(seed: Record<string, unknown>): Partial<GadgetFields> {
  const present = (field: keyof GadgetFields) => seed[field] !== undefined;
  if (present('withdrawalSubsidyEnabled'))
    requireValue(typeof seed.withdrawalSubsidyEnabled === 'boolean', 'invalid withdrawalSubsidyEnabled');
  return {
    ...(present('withdrawalSubsidyEnabled') ? { withdrawalSubsidyEnabled: seed.withdrawalSubsidyEnabled as boolean } : {}),
    ...(present('withdrawalPriceFeedAddress')
      ? { withdrawalPriceFeedAddress: stringField(seed.withdrawalPriceFeedAddress, 'withdrawalPriceFeedAddress', address) }
      : {}),
    ...(present('withdrawalPriceFeedCodeHash')
      ? {
          withdrawalPriceFeedCodeHash: stringField(
            seed.withdrawalPriceFeedCodeHash,
            'withdrawalPriceFeedCodeHash',
            bytes32,
          ),
        }
      : {}),
    ...(present('withdrawalFee') ? { withdrawalFee: stringField(seed.withdrawalFee, 'withdrawalFee', decimal) } : {}),
  };
}

const u64 = 2n ** 64n;
const u128 = 2n ** 128n;

function boundedDecimal(value: unknown, name: string, limit: bigint, nonzero = true): string {
  const text = stringField(value, name, decimal);
  requireValue(BigInt(text) < limit && (!nonzero || BigInt(text) > 0n), `${name} is out of range`);
  return text;
}

// A hostname in lowercase. The zkPassport SDK lowercases the hostname that it binds a proof to.
const hostname = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

function parseVerification(value: unknown): VerificationSeed {
  const verification = record(value, 'verification');
  const verificationFields = ['service', 'policy', 'depositLimit'];
  requireValue(
    Object.keys(verification).length === verificationFields.length &&
      verificationFields.every(field => field in verification),
    `verification must contain ${verificationFields.join(', ')}`,
  );
  const service = record(verification.service, 'verification.service');
  requireValue(
    Object.keys(service).length === 2 && 'domain' in service && 'devMode' in service,
    'verification.service must contain domain and devMode',
  );
  requireValue(typeof service.devMode === 'boolean', 'invalid verification.service.devMode');
  const policy = record(verification.policy, 'verification.policy');
  const fields = ['duration', 'enforceUniqueness', 'bindingPeriod', 'identityNamespace', 'excludedCountries'];
  requireValue(
    Object.keys(policy).length === fields.length && fields.every(field => field in policy),
    `verification.policy must contain ${fields.join(', ')}`,
  );
  requireValue(typeof policy.enforceUniqueness === 'boolean', 'invalid verification.policy.enforceUniqueness');
  const countries = policy.excludedCountries;
  requireValue(
    Array.isArray(countries) &&
      countries.length > 0 &&
      countries.length <= 16 &&
      countries.every((code, index) => /^[A-Z]{3}$/.test(String(code)) && (index === 0 || countries[index - 1] < code)),
    'verification.policy.excludedCountries must be 1 to 16 ISO alpha-3 codes in ascending order',
  );
  return {
    service: {
      domain: stringField(service.domain, 'verification.service.domain', hostname),
      devMode: service.devMode as boolean,
    },
    policy: {
      duration: boundedDecimal(policy.duration, 'verification.policy.duration', u64),
      enforceUniqueness: policy.enforceUniqueness as boolean,
      bindingPeriod: boundedDecimal(policy.bindingPeriod, 'verification.policy.bindingPeriod', u64, false),
      identityNamespace: stringField(policy.identityNamespace, 'verification.policy.identityNamespace', decimal),
      excludedCountries: countries as string[],
    },
    depositLimit: boundedDecimal(verification.depositLimit, 'verification.depositLimit', u128),
  };
}

export function parseSeed(value: unknown): BridgeSeed {
  const seed = record(value, 'bridge seed');
  const unknown = Object.keys(seed).filter(key => !seedFields.includes(key));
  // The L1 and Registry belong to the environment, the rollup comes from the Registry, the TEE contracts and the
  // refund verifiers come from the bridge factory, and salts are derived.
  requireValue(unknown.length === 0, `bridge seed has fields it must not carry: ${unknown.join(', ')}`);
  const txAmountCap = stringField(seed.txAmountCap, 'txAmountCap', decimal);
  requireValue(BigInt(txAmountCap) > 0n && BigInt(txAmountCap) < u128, 'txAmountCap must be a nonzero uint128');
  const common: CommonSeed = {
    underlyingAddress: stringField(seed.underlyingAddress, 'underlyingAddress', address),
    underlyingCodeHash: stringField(seed.underlyingCodeHash, 'underlyingCodeHash', bytes32),
    bridgeFactory: parseUnitId('bridgeFactory', seed.bridgeFactory, 'bridgeFactory'),
    rollupVersion: stringField(seed.rollupVersion, 'rollupVersion', decimal),
    txAmountCap,
  };
  if (seed.verification !== undefined) {
    const plainFields = Object.keys(seed).filter(key => !['verification', ...Object.keys(common)].includes(key));
    requireValue(plainFields.length === 0, `a verified bridge seed must not carry: ${plainFields.join(', ')}`);
    return { ...common, verification: parseVerification(seed.verification) };
  }
  return {
    ...common,
    rate: stringField(seed.rate, 'rate', decimal),
    globalLimit: stringField(seed.globalLimit, 'globalLimit', decimal),
    ...gadgetFields(seed),
  };
}

// A seed document has a deployment, its policies and its L2 token. A document from before the split also has the
// ClaimFPC of the bridge's FPC funder, and more policies. zk.money reads those, and Oxide does not.
export function parseSeedDocument(value: unknown): BridgeSeedDocument {
  const document = record(value, 'bridge seed document');
  const unknown = Object.keys(document).filter(section => !['deployment', 'policies', 'token', 'claimFpc'].includes(section));
  requireValue(
    unknown.length === 0 && ['deployment', 'policies', 'token'].every(section => section in document),
    'bridge seed document must contain deployment, policies and token, and can contain claimFpc',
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
  const pricing = record(record(document.policies, 'policies').pricing, 'policies.pricing');
  return {
    deployment: parseSeed(document.deployment),
    policies: {
      pricing: {
        subsidyPerProverClaim: stringField(
          pricing.subsidyPerProverClaim,
          'policies.pricing.subsidyPerProverClaim',
          decimal,
        ),
      },
    },
    token: { name, symbol, decimals: token.decimals as number },
  };
}

// Published seed bytes contain only deployment inputs. Token metadata and policy stay in the checked-in document; the
// deployed token address is fixed in the bridge receipt.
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
