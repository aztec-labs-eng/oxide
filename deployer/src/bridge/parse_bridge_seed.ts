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

export function parseSeed(value: unknown): BridgeSeed {
  const seed = record(value, 'bridge seed');
  const unknown = Object.keys(seed).filter(key => !seedFields.includes(key));
  // The L1 and Registry belong to the environment, the rollup comes from the Registry, the TEE contracts and the
  // refund verifiers come from the bridge factory, and salts are derived.
  requireValue(unknown.length === 0, `bridge seed has fields it must not carry: ${unknown.join(', ')}`);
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
