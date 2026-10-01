import { readFileSync } from 'node:fs';
import path from 'node:path';
import { catalogPath, fileSha256, publishCatalogFile } from './catalog.js';
import { parseJson, record, requireValue, root, stringField } from './lib/commands.js';
import { deployEnvironment } from './lib/environment.js';

const label = /^[a-z][a-z0-9-]*[a-z0-9]$/;
const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;

// A bridge seed: what one bridge is deployed with on top of its environment's chain. The checked-in file is
// deployments/seeds/<bridge ID>.json, so the filename carries the bridge identity.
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

// The bridge ID a seed filename names in an environment.
export function seedBridgeId(filename: string, environment: string): string {
  const bridgeId = stringField(filename, 'seed filename', /^brg-[a-z0-9-]+\.json$/).slice(0, -'.json'.length);
  requireValue(label.test(bridgeId) && bridgeId.startsWith(`brg-${environment}-`) && bridgeId.length <= 48,
    `seed filename must be brg-${environment}-<name>.json, at most 48 characters before .json`);
  return bridgeId;
}

export function publishSeed(args: string[]): void {
  const [filename, bucket, expectedHash, ...extra] = args;
  requireValue(filename && bucket && expectedHash && extra.length === 0,
    'usage: publish_seed SEED_FILENAME BUCKET SHA256');
  const environment = deployEnvironment().name;
  const bridgeId = seedBridgeId(filename, environment);
  const file = path.join(root, 'deployments/seeds', filename);
  parseSeed(parseJson(readFileSync(file), 'bridge seed'));
  requireValue(fileSha256(file) === expectedHash, 'seed changed since core preparation');
  const ref = publishCatalogFile(bucket,
    catalogPath(environment, `deployments/seeds/${bridgeId}`), file, digest => `${digest}.json`);
  console.log(JSON.stringify(ref, null, 2));
}
