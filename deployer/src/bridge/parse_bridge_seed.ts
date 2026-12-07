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

// The deployment inputs of a bridge: the values that the Portal binds. The catalog publishes them, and their hash is
// fixed for the bridge.
export type BridgeSeed = {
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
  // The rate at which the deposit limit of the Portal refills, and the limit.
  rate: string;
  globalLimit: string;
  // "none": the Portal names no DepositAuth. Omitted: the Portal names the DepositAuth of its bridge factory, or none
  // when the bridge factory has no L2 contracts.
  depositAuth?: 'none';
} & Partial<GadgetFields>;

// The fields of a seed from before the split that configured the gadgets of the bridge: the withdrawal executors, their
// subsidies and the FPC funder. zk.money deploys the gadgets now, and Oxide does not read these fields. A seed keeps
// them in their place, so that its published bytes, and the seed hash that is fixed for its bridge, do not change.
type GadgetFields = {
  withdrawalSubsidyEnabled: boolean;
  withdrawalPriceFeedAddress: string;
  withdrawalPriceFeedCodeHash: string;
  withdrawalFee: string;
};

export type BridgeToken = { name: string; symbol: string; decimals: number };
// The limit of one authorization at the Portal for each tier of the DepositAuth of the bridge factory, keyed by tier
// ID. The root sets them on the DepositAuth. The published seed does not contain them, so a bridge can get a limit
// after its first run and keep its Portal.
export type BridgeVerification = { depositLimits: Record<string, string> };
export type BridgeSeedDocument = {
  deployment: BridgeSeed;
  token: BridgeToken;
  verification?: BridgeVerification;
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
  'depositAuth',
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

const u128 = 2n ** 128n;
// OxidePortal.MAX_PARTS.
const portalMaxParts = 16n;

export function boundedDecimal(value: unknown, name: string, limit: bigint, nonzero = true): string {
  const text = stringField(value, name, decimal);
  requireValue(BigInt(text) < limit && (!nonzero || BigInt(text) > 0n), `${name} is out of range`);
  return text;
}

export function parseSeed(value: unknown): BridgeSeed {
  const seed = record(value, 'bridge seed');
  const unknown = Object.keys(seed).filter(key => !seedFields.includes(key));
  // The L1 and Registry belong to the environment, the rollup comes from the Registry, the TEE contracts and the
  // refund verifiers come from the bridge factory, and salts are derived.
  requireValue(unknown.length === 0, `bridge seed has fields it must not carry: ${unknown.join(', ')}`);
  const txAmountCap = stringField(seed.txAmountCap, 'txAmountCap', decimal);
  requireValue(BigInt(txAmountCap) > 0n && BigInt(txAmountCap) < u128, 'txAmountCap must be a nonzero uint128');
  requireValue(seed.depositAuth === undefined || seed.depositAuth === 'none', 'depositAuth must be "none" or absent');
  return {
    underlyingAddress: stringField(seed.underlyingAddress, 'underlyingAddress', address),
    underlyingCodeHash: stringField(seed.underlyingCodeHash, 'underlyingCodeHash', bytes32),
    bridgeFactory: parseUnitId('bridgeFactory', seed.bridgeFactory, 'bridgeFactory'),
    rollupVersion: stringField(seed.rollupVersion, 'rollupVersion', decimal),
    txAmountCap,
    rate: stringField(seed.rate, 'rate', decimal),
    globalLimit: stringField(seed.globalLimit, 'globalLimit', decimal),
    ...(seed.depositAuth === undefined ? {} : { depositAuth: 'none' as const }),
    ...gadgetFields(seed),
  };
}

function parseBridgeVerification(value: unknown): BridgeVerification {
  const verification = record(value, 'verification');
  requireValue(
    Object.keys(verification).length === 1 && 'depositLimits' in verification,
    'verification must contain only depositLimits',
  );
  const limits = record(verification.depositLimits, 'verification.depositLimits');
  requireValue(Object.keys(limits).length > 0, 'verification.depositLimits must have a limit');
  return {
    depositLimits: Object.fromEntries(
      Object.entries(limits).map(([tier, limit]) => {
        requireValue(decimal.test(tier) && BigInt(tier) < 2n ** 32n, `invalid tier ${tier} in verification.depositLimits`);
        return [tier, boundedDecimal(limit, `verification.depositLimits.${tier}`, u128)];
      }),
    ),
  };
}

// A seed document has a deployment and its L2 token, and can have the deposit limits of its Portal. It has no other
// section but its policies. Oxide reads no policy: a document from before Oxide dropped the ProverSubsidy has them,
// and one from before the split has more, which zk.money reads. zk.money keeps the ClaimFPC of a bridge in its own
// seed, so a document with a `claimFpc` section is not valid.
export function parseSeedDocument(value: unknown): BridgeSeedDocument {
  const document = record(value, 'bridge seed document');
  const unknown = Object.keys(document).filter(
    section => !['deployment', 'policies', 'token', 'verification'].includes(section),
  );
  requireValue(
    unknown.length === 0 && ['deployment', 'token'].every(section => section in document),
    'bridge seed document must contain deployment and token, and can contain policies and verification',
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
  const deployment = parseSeed(document.deployment);
  const verification = document.verification === undefined ? undefined : parseBridgeVerification(document.verification);
  requireValue(
    verification === undefined || deployment.depositAuth === undefined,
    'a bridge seed with "depositAuth": "none" has no verification',
  );
  // The Portal takes at most MAX_PARTS parts of the note cap in one authorized deposit. DepositAuth keeps a limit
  // for the life of the Portal, so the seed cannot give a limit that no deposit can reach.
  for (const [tier, limit] of Object.entries(verification?.depositLimits ?? {}))
    requireValue(
      BigInt(limit) <= portalMaxParts * BigInt(deployment.txAmountCap),
      `verification.depositLimits.${tier} is above ${portalMaxParts} parts of txAmountCap, ` +
        'the largest authorized deposit of the Portal',
    );
  return {
    deployment,
    token: { name, symbol, decimals: token.decimals as number },
    ...(verification === undefined ? {} : { verification }),
  };
}

// Published seed bytes contain only deployment inputs. Token metadata stays in the checked-in document; the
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
