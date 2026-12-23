import { readFileSync } from 'node:fs';
import path from 'node:path';

import { type PinnedContract, boundedDecimal, pinnedContract, seedsDirectory } from '../bridge/parse_bridge_seed.js';
import { exactRecord, parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { environmentName } from '../lib/environment.js';
import { sha256 } from '../lib/s3_catalog_store.js';
import { seedName } from '../lib/seed_name.js';
import { parseUnitId } from '../lib/unit_id.js';
import { maxCountries } from './credentials_policy.js';

const decimal = /^(0|[1-9][0-9]*)$/;

// The proofs that a provider accepts. The constructors of its contracts take them, so they are fixed for the provider.
export type VerificationService = {
  // The hostname that the wallet's zkPassport requests come from, in lowercase, such as zk.money.
  domain: string;
  // Also accept proofs of zkPassport's mock documents. Only a test environment sets it.
  devMode: boolean;
};

// What a proof must show for a credential. `methods` empty means each document that its issuer signed.
export type PolicyRequirements = {
  // 0 for no check.
  minimumAge: number;
  sanctions: 'none' | 'normal' | 'strict';
  faceMatch: 'none' | 'regular' | 'strict';
  methods: ('chip' | 'aadhaar')[];
  // ISO alpha-3 codes in ascending order. An empty list is no check.
  includedCountries: string[];
  excludedCountries: string[];
};

// One policy of a ZkPassportCredentials contract. Its owner has no powers over it, except to retire it.
export type VerificationPolicy = {
  // With the L2 deployer account, it gives the ID of the policy.
  salt: string;
  requirements: PolicyRequirements;
  // How long a credential lasts, in seconds.
  duration: string;
  // The rule of one account per passport. It has no end.
  enforceUniqueness: boolean;
};

// One ZkPassportCredentials contract, with the ZkPassportPolicyEvaluator that checks its proofs, and its policies.
export type VerificationProvider = { service: VerificationService; policies: VerificationPolicy[] };

// One tier of the DepositAuth: the holders of policy `policy` of provider `provider`, by their indices.
export type VerificationTier = { provider: number; policy: number };

// The L2 contracts of a bridge factory: the two contracts of each provider, and one DepositAuth whose tiers name the
// policies. The ID of a tier is its index in the list. Each list only grows, and an entry does not
// change: the L2 contracts cannot change or remove a policy or a tier. Each Portal of the factory names the
// DepositAuth, unless the seed of its bridge sets `"depositAuth": "none"`.
export type VerificationSeed = { providers: VerificationProvider[]; tiers: VerificationTier[] };

export type BridgeFactorySeed = {
  // The L2 every bridge of the factory serves: a rollup version the environment's Aztec Registry knows.
  rollupVersion: string;
  // Omitted: the factory deploys its own CertManager and NitroValidator. When set, the TeeRegistry uses these
  // already-deployed ones instead; the NitroValidator must point at the pinned CertManager.
  teeAttestation?: {
    certManager: PinnedContract;
    nitroValidator: PinnedContract;
  };
};

// The seed of a bridge factory. `verification` is outside the `deployment` values, so the L2 contracts can get
// policies, providers and tiers after the first run, and the bridge factory keeps its ID and its Portals. Omitted: the
// factory has no L2 contracts, and its Portals name no DepositAuth.
export type BridgeFactorySeedDocument = { deployment: BridgeFactorySeed; verification?: VerificationSeed };

function teeAttestation(value: unknown): NonNullable<BridgeFactorySeed['teeAttestation']> {
  const pins = exactRecord(value, 'teeAttestation', ['certManager', 'nitroValidator']);
  return {
    certManager: pinnedContract(pins.certManager, 'teeAttestation.certManager'),
    nitroValidator: pinnedContract(pins.nitroValidator, 'teeAttestation.nitroValidator'),
  };
}

const u64 = 2n ** 64n;

// A hostname in lowercase. The zkPassport SDK lowercases the hostname that it binds a proof to.
const hostname = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

// A list with at least one entry.
function nonemptyList(value: unknown, name: string): unknown[] {
  requireValue(Array.isArray(value) && value.length > 0, `${name} must be a list with at least one entry`);
  return value as unknown[];
}

function parseService(value: unknown, name: string): VerificationService {
  const service = exactRecord(value, name, ['domain', 'devMode']);
  requireValue(typeof service.devMode === 'boolean', `invalid ${name}.devMode`);
  return { domain: stringField(service.domain, `${name}.domain`, hostname), devMode: service.devMode };
}

function countryList(value: unknown, name: string): string[] {
  requireValue(
    Array.isArray(value) &&
      value.every((code, index) => /^[A-Z]{3}$/.test(String(code)) && (index === 0 || value[index - 1] < code)),
    `${name} must be ISO alpha-3 codes in ascending order`,
  );
  return value as string[];
}

function oneOf<T extends string>(value: unknown, name: string, values: readonly T[]): T {
  requireValue(values.includes(value as T), `${name} must be ${values.join(', ')}`);
  return value as T;
}

function parseRequirements(value: unknown, name: string): PolicyRequirements {
  const r = exactRecord(value, name, [
    'minimumAge',
    'sanctions',
    'faceMatch',
    'methods',
    'includedCountries',
    'excludedCountries',
  ]);
  const { minimumAge, methods } = r;
  requireValue(
    Number.isSafeInteger(minimumAge) && (minimumAge as number) >= 0 && (minimumAge as number) <= 99,
    `${name}.minimumAge must be 0 to 99`,
  );
  requireValue(Array.isArray(methods), `${name}.methods must be a list`);
  const requirements = {
    minimumAge: minimumAge as number,
    sanctions: oneOf(r.sanctions, `${name}.sanctions`, ['none', 'normal', 'strict']),
    faceMatch: oneOf(r.faceMatch, `${name}.faceMatch`, ['none', 'regular', 'strict']),
    methods: (methods as unknown[]).map(method => oneOf<PolicyRequirements['methods'][number]>(method, `${name}.methods`, ['chip', 'aadhaar'])),
    includedCountries: countryList(r.includedCountries, `${name}.includedCountries`),
    excludedCountries: countryList(r.excludedCountries, `${name}.excludedCountries`),
  };
  requireValue(
    requirements.includedCountries.length + requirements.excludedCountries.length <= maxCountries,
    `${name} must have at most ${maxCountries} countries`,
  );
  return requirements;
}

// A policy in the types that create_policy takes. create_policy checks the rules of a policy, but it accepts one that no
// proof can satisfy, or a method that no proof can use. Nothing removes a policy, so this refuses both:
// - The evaluator takes a salted identifier for the one-account rule, and zkPassport makes one only with a strict face
//   match.
// - The zkPassport library accepts an Aadhaar only with a strict face match, and an Aadhaar proves no nationality.
function parsePolicy(value: unknown, name: string): VerificationPolicy {
  const policy = exactRecord(value, name, ['salt', 'requirements', 'duration', 'enforceUniqueness']);
  requireValue(typeof policy.enforceUniqueness === 'boolean', `invalid ${name}.enforceUniqueness`);
  const requirements = parseRequirements(policy.requirements, `${name}.requirements`);
  const { faceMatch, methods, includedCountries, excludedCountries } = requirements;
  const strict = faceMatch === 'strict';
  requireValue(strict || !policy.enforceUniqueness, `${name}: enforceUniqueness needs the faceMatch strict`);
  if (methods.includes('aadhaar')) {
    requireValue(strict, `${name}: the method aadhaar needs the faceMatch strict`);
    requireValue(
      includedCountries.length + excludedCountries.length === 0,
      `${name}: the method aadhaar allows no country list`,
    );
  }
  return {
    salt: boundedDecimal(policy.salt, `${name}.salt`, 2n ** 128n, false),
    requirements,
    duration: boundedDecimal(policy.duration, `${name}.duration`, u64, false),
    enforceUniqueness: policy.enforceUniqueness,
  };
}

function parseTier(value: unknown, name: string, providers: VerificationProvider[]): VerificationTier {
  const tier = exactRecord(value, name, ['provider', 'policy']);
  const { provider, policy } = tier;
  requireValue(
    Number.isSafeInteger(provider) && Number.isSafeInteger(policy) && (provider as number) >= 0 && (policy as number) >= 0,
    `${name} must name a provider and a policy by their indices`,
  );
  requireValue(
    (policy as number) < (providers[provider as number]?.policies.length ?? 0),
    `${name} names a policy that the providers do not have`,
  );
  return { provider: provider as number, policy: policy as number };
}

export function parseVerificationSeed(value: unknown, name = 'verification'): VerificationSeed {
  const verification = exactRecord(value, name, ['providers', 'tiers']);
  const providers = nonemptyList(verification.providers, `${name}.providers`).map((item, index) => {
    const provider = exactRecord(item, `${name}.providers[${index}]`, ['service', 'policies']);
    const policies = nonemptyList(provider.policies, `${name}.providers[${index}].policies`).map((policy, id) =>
      parsePolicy(policy, `${name}.providers[${index}].policies[${id}]`),
    );
    requireValue(
      new Set(policies.map(policy => policy.salt)).size === policies.length,
      `${name}.providers[${index}] has two policies with one salt`,
    );
    return { service: parseService(provider.service, `${name}.providers[${index}].service`), policies };
  });
  return {
    providers,
    tiers: nonemptyList(verification.tiers, `${name}.tiers`).map((tier, index) =>
      parseTier(tier, `${name}.tiers[${index}]`, providers),
    ),
  };
}

export function parseBridgeFactorySeed(value: unknown): BridgeFactorySeed {
  const seed = record(value, 'bridge factory seed');
  requireValue(
    !('hostRelease' in seed),
    'bridge factory seed must not name a host release; the deploy takes the host release that its run built',
  );
  const fields = ['rollupVersion', 'teeAttestation'];
  const unknown = Object.keys(seed).filter(key => !fields.includes(key));
  // The L1 and Registry belong to the environment, the rollup comes from the Registry, the PCR0 comes from the host
  // release of the deploy run, and the owner is the environment's Portal owner.
  requireValue(unknown.length === 0, `bridge factory seed has fields it must not carry: ${unknown.join(', ')}`);
  const tee = seed.teeAttestation === undefined ? undefined : teeAttestation(seed.teeAttestation);
  return {
    rollupVersion: stringField(seed.rollupVersion, 'rollupVersion', decimal),
    ...(tee === undefined ? {} : { teeAttestation: tee }),
  };
}

export function parseBridgeFactorySeedDocument(value: unknown): BridgeFactorySeedDocument {
  const document = record(value, 'bridge factory seed document');
  requireValue(
    'deployment' in document && Object.keys(document).every(section => ['deployment', 'verification'].includes(section)),
    'bridge factory seed document must contain deployment, and can contain verification',
  );
  return {
    deployment: parseBridgeFactorySeed(document.deployment),
    ...(document.verification === undefined ? {} : { verification: parseVerificationSeed(document.verification) }),
  };
}

// Published seed bytes contain only the deployment inputs, as for a bridge. The bridge factory record keeps the L2
// contracts with the policies and the tiers of `verification`.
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
