import { readFileSync } from 'node:fs';
import path from 'node:path';

import { type PinnedContract, boundedDecimal, pinnedContract, seedsDirectory } from '../bridge/parse_bridge_seed.js';
import { parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { environmentName } from '../lib/environment.js';
import { sha256 } from '../lib/s3_catalog_store.js';
import { seedName } from '../lib/seed_name.js';
import { parseUnitId } from '../lib/unit_id.js';

const decimal = /^(0|[1-9][0-9]*)$/;

// The L2 contracts of a bridge factory. The root deploys a ZkPassportCredentials contract with one policy, and a
// DepositAuth contract with one tier: a credential of that policy. Each Portal of the factory names the DepositAuth,
// unless the seed of its bridge sets `"depositAuth": "none"`.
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
};

export type BridgeFactorySeed = {
  // The L2 every bridge of the factory serves: a rollup version the environment's Aztec Registry knows.
  rollupVersion: string;
  // Omitted: the factory deploys its own CertManager and NitroValidator. When set, the TeeRegistry uses these
  // already-deployed ones instead; the NitroValidator must point at the pinned CertManager.
  teeAttestation?: {
    certManager: PinnedContract;
    nitroValidator: PinnedContract;
  };
  // Omitted: the factory has no L2 contracts, and its Portals name no DepositAuth.
  verification?: VerificationSeed;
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

const u64 = 2n ** 64n;

// A hostname in lowercase. The zkPassport SDK lowercases the hostname that it binds a proof to.
const hostname = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

function parseVerification(value: unknown): VerificationSeed {
  const verification = record(value, 'verification');
  requireValue(
    Object.keys(verification).length === 2 && 'service' in verification && 'policy' in verification,
    'verification must contain service and policy',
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
  };
}

export function parseBridgeFactorySeed(value: unknown): BridgeFactorySeed {
  const seed = record(value, 'bridge factory seed');
  requireValue(
    !('hostRelease' in seed),
    'bridge factory seed must not name a host release; the deploy takes the host release that its run built',
  );
  const fields = ['rollupVersion', 'teeAttestation', 'verification'];
  const unknown = Object.keys(seed).filter(key => !fields.includes(key));
  // The L1 and Registry belong to the environment, the rollup comes from the Registry, the PCR0 comes from the host
  // release of the deploy run, and the owner is the environment's Portal owner.
  requireValue(unknown.length === 0, `bridge factory seed has fields it must not carry: ${unknown.join(', ')}`);
  const tee = seed.teeAttestation === undefined ? undefined : teeAttestation(seed.teeAttestation);
  return {
    rollupVersion: stringField(seed.rollupVersion, 'rollupVersion', decimal),
    ...(tee === undefined ? {} : { teeAttestation: tee }),
    ...(seed.verification === undefined ? {} : { verification: parseVerification(seed.verification) }),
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
    seedsDirectory(),
    stringField(environment, 'environment', environmentName),
    'bridge-factories',
    `${seedName(environment, parseUnitId('bridgeFactory', id))}.json`,
  );
}

// The checked-in seed document of one bridge factory in one environment.
export function readBridgeFactorySeedDocument(environment: unknown, id: unknown): BridgeFactorySeedDocument {
  return parseBridgeFactorySeedDocument(
    parseJson(readFileSync(bridgeFactorySeedFile(environment, id)), 'bridge factory seed'),
  );
}
