import { Fr } from '@aztec-labs/aztec.js/fields';

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { type PinnedContract, boundedDecimal, pinnedContract, seedsDirectory } from '../bridge/parse_bridge_seed.js';
import { parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { environmentName } from '../lib/environment.js';
import { sha256 } from '../lib/s3_catalog_store.js';
import { seedName } from '../lib/seed_name.js';
import { parseUnitId } from '../lib/unit_id.js';

const decimal = /^(0|[1-9][0-9]*)$/;

// The proofs that a ZkPassportCredentials contract accepts. Its constructor takes them, so they are fixed for the
// contract.
export type VerificationService = {
  // The hostname that the wallet's zkPassport requests come from, in lowercase, such as zk.money.
  domain: string;
  // Also accept proofs of zkPassport's mock documents. Only a test environment sets it.
  devMode: boolean;
};

// One policy of a ZkPassportCredentials contract: what a user needs for a credential.
export type VerificationPolicy = {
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

// One ZkPassportCredentials contract and its policies. The ID of a policy is its index in the list.
export type VerificationProvider = { service: VerificationService; policies: VerificationPolicy[] };

// One tier of the DepositAuth: the holders of policy `policy` of provider `provider`, by their indices.
export type VerificationTier = { provider: number; policy: number };

// The L2 contracts of a bridge factory: one ZkPassportCredentials contract for each provider, and one DepositAuth whose
// tiers name the policies. The ID of a tier is its index in the list. Each list only grows, and an entry does not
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
// ZkPassportCredentials.MAX_CREDENTIAL_DURATION: ten years of 365 days.
const maxCredentialDuration = 10n * 365n * 86400n;

// A hostname in lowercase. The zkPassport SDK lowercases the hostname that it binds a proof to.
const hostname = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

// A list with at least one entry.
function nonemptyList(value: unknown, name: string): unknown[] {
  requireValue(Array.isArray(value) && value.length > 0, `${name} must be a list with at least one entry`);
  return value as unknown[];
}

function parseService(value: unknown, name: string): VerificationService {
  const service = record(value, name);
  requireValue(
    Object.keys(service).length === 2 && 'domain' in service && 'devMode' in service,
    `${name} must contain domain and devMode`,
  );
  requireValue(typeof service.devMode === 'boolean', `invalid ${name}.devMode`);
  return { domain: stringField(service.domain, `${name}.domain`, hostname), devMode: service.devMode };
}

// A policy that create_policy takes: it refuses the same values that this refuses.
function parsePolicy(value: unknown, name: string): VerificationPolicy {
  const policy = record(value, name);
  const fields = ['duration', 'enforceUniqueness', 'bindingPeriod', 'identityNamespace', 'excludedCountries'];
  requireValue(
    Object.keys(policy).length === fields.length && fields.every(field => field in policy),
    `${name} must contain ${fields.join(', ')}`,
  );
  requireValue(typeof policy.enforceUniqueness === 'boolean', `invalid ${name}.enforceUniqueness`);
  const countries = policy.excludedCountries;
  requireValue(
    Array.isArray(countries) &&
      countries.length > 0 &&
      countries.length <= 16 &&
      countries.every((code, index) => /^[A-Z]{3}$/.test(String(code)) && (index === 0 || countries[index - 1] < code)),
    `${name}.excludedCountries must be 1 to 16 ISO alpha-3 codes in ascending order`,
  );
  const duration = boundedDecimal(policy.duration, `${name}.duration`, maxCredentialDuration + 1n);
  const bindingPeriod = boundedDecimal(policy.bindingPeriod, `${name}.bindingPeriod`, u64, false);
  const identityNamespace = boundedDecimal(policy.identityNamespace, `${name}.identityNamespace`, Fr.MODULUS, false);
  // A policy without the rule of one account per passport has no binding period and no namespace. A credential lasts
  // at most one binding period.
  requireValue(
    policy.enforceUniqueness || (bindingPeriod === '0' && identityNamespace === '0'),
    `${name} has a binding period or a namespace without the rule of one account per passport`,
  );
  requireValue(
    bindingPeriod === '0' || BigInt(duration) <= BigInt(bindingPeriod),
    `${name}.duration is above its binding period`,
  );
  return {
    duration,
    enforceUniqueness: policy.enforceUniqueness,
    bindingPeriod,
    identityNamespace,
    excludedCountries: countries as string[],
  };
}

function parseTier(value: unknown, name: string, providers: VerificationProvider[]): VerificationTier {
  const tier = record(value, name);
  requireValue(
    Object.keys(tier).length === 2 && 'provider' in tier && 'policy' in tier,
    `${name} must contain provider and policy`,
  );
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
  const verification = record(value, name);
  requireValue(
    Object.keys(verification).length === 2 && 'providers' in verification && 'tiers' in verification,
    `${name} must contain providers and tiers`,
  );
  const providers = nonemptyList(verification.providers, `${name}.providers`).map((item, index) => {
    const provider = record(item, `${name}.providers[${index}]`);
    requireValue(
      Object.keys(provider).length === 2 && 'service' in provider && 'policies' in provider,
      `${name}.providers[${index}] must contain service and policies`,
    );
    return {
      service: parseService(provider.service, `${name}.providers[${index}].service`),
      policies: nonemptyList(provider.policies, `${name}.providers[${index}].policies`).map((policy, id) =>
        parsePolicy(policy, `${name}.providers[${index}].policies[${id}]`),
      ),
    };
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
