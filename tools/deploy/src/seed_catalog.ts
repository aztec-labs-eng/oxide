import { readFileSync } from 'node:fs';
import path from 'node:path';
import { catalogPath, fileSha256, publishCatalogFile } from './catalog.js';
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
  parseSeed(parseJson(readFileSync(file), 'bridge seed'));
  requireValue(fileSha256(file) === expectedHash, 'seed changed since core preparation');
  const ref = publishCatalogFile(bucket,
    catalogPath(environment, `deployments/seeds/${bridgeId}`), file, digest => `${digest}.json`);
  console.log(JSON.stringify(ref, null, 2));
}
