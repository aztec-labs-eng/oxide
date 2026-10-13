import path from 'node:path';

import { type PinnedContract, pinnedContract } from '../bridge/parse_bridge_seed.js';
import { record, requireValue, root, stringField } from '../lib/commands.js';
import { environmentName } from '../lib/environment.js';
import { sha256 } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';

const decimal = /^(0|[1-9][0-9]*)$/;
// The host release ID grammar of deployer/src/tee/host_release.ts.
export const hostReleaseIdPattern = /^enc-[a-z0-9-]{1,27}$/;

export type BridgeFactorySeed = {
  // The L2 every bridge of the factory serves: a rollup version the environment's Aztec Registry knows.
  rollupVersion: string;
  // The host release whose enclave measurement (PCR0) the TeeRegistry accepts.
  hostRelease: string;
  // Omitted: the factory deploys its own CertManager and NitroValidator. When set, the TeeRegistry uses these
  // already-deployed ones instead; the NitroValidator must point at the pinned CertManager.
  teeAttestation?: {
    certManager: PinnedContract;
    nitroValidator: PinnedContract;
  };
};

export type BridgeFactorySeedDocument = { deployment: BridgeFactorySeed };

function teeAttestation(value: unknown): NonNullable<BridgeFactorySeed['teeAttestation']> {
  const pins = record(value, 'teeAttestation');
  requireValue(
    Object.keys(pins).length === 2 && 'certManager' in pins && 'nitroValidator' in pins,
    'teeAttestation must contain certManager and nitroValidator',
  );
  return {
    certManager: pinnedContract(pins.certManager, 'teeAttestation.certManager'),
    nitroValidator: pinnedContract(pins.nitroValidator, 'teeAttestation.nitroValidator'),
  };
}

export function parseBridgeFactorySeed(value: unknown): BridgeFactorySeed {
  const seed = record(value, 'bridge factory seed');
  const fields = ['rollupVersion', 'hostRelease', 'teeAttestation'];
  const unknown = Object.keys(seed).filter(key => !fields.includes(key));
  // The L1 and Registry belong to the environment, the rollup comes from the Registry, the PCR0 comes from the host
  // release, and the owner is the environment's Portal owner.
  requireValue(unknown.length === 0, `bridge factory seed has fields it must not carry: ${unknown.join(', ')}`);
  const tee = seed.teeAttestation === undefined ? undefined : teeAttestation(seed.teeAttestation);
  return {
    rollupVersion: stringField(seed.rollupVersion, 'rollupVersion', decimal),
    hostRelease: stringField(seed.hostRelease, 'hostRelease', hostReleaseIdPattern),
    ...(tee === undefined ? {} : { teeAttestation: tee }),
  };
}

export function parseBridgeFactorySeedDocument(value: unknown): BridgeFactorySeedDocument {
  const document = record(value, 'bridge factory seed document');
  requireValue(
    Object.keys(document).length === 1 && 'deployment' in document,
    'bridge factory seed document must contain only deployment',
  );
  return { deployment: parseBridgeFactorySeed(document.deployment) };
}

// Published seed bytes contain only the deployment inputs, as for a bridge.
export function bridgeFactorySeedBytes(document: BridgeFactorySeedDocument): Buffer {
  return Buffer.from(`${JSON.stringify(document.deployment, null, 2)}\n`);
}

export function bridgeFactorySeedSha256(document: BridgeFactorySeedDocument): string {
  return sha256(bridgeFactorySeedBytes(document));
}

// The checked-in seed of one bridge factory in one environment.
export function bridgeFactorySeedFile(environment: unknown, id: unknown): string {
  return path.join(
    root,
    'environments/deployments/seeds',
    stringField(environment, 'environment', environmentName),
    'bridge-factories',
    `${parseUnitId('bridgeFactory', id)}.json`,
  );
}
