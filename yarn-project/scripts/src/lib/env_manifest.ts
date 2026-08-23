import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import type { VersionDeployment } from '@oxide/deploy-lib/state.js';

import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The `<env>.json` env-manifest document and the publisher every unit goes through. One
 * CloudFront-fronted object per env holds the shared (version-independent) block plus every version's
 * current+history tuple.
 *
 * A publisher that can read the whole of `shared` writes a total render rather than a patch: it rebuilds
 * the block from SSM, which is the source of truth for all of it, and a per-version publish additionally
 * replaces its own `versions.<version>` entry. Two such units racing therefore agree on `shared` instead
 * of dropping each other's keys. A publisher that owns only part of the block — the resolver, which owns
 * its two endpoints and nothing else — patches those keys instead. Versions with no entry in this run are
 * carried through untouched, so a torn-down version keeps its published record.
 */

// ajv + ajv-formats ship CommonJS default exports; unwrap defensively rather than flipping
// esModuleInterop for the whole workspace.
type AjvCtor = new (opts?: { allErrors?: boolean; strict?: boolean }) => {
  compile: (schema: unknown) => ValidateFunction;
};
const Ajv: AjvCtor = ((AjvDefault as { default?: unknown }).default ?? AjvDefault) as AjvCtor;
const addFormats: (ajv: unknown) => void = ((addFormatsDefault as { default?: unknown }).default ??
  addFormatsDefault) as (ajv: unknown) => void;

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/**
 * The env's ClaimFPC: the counterfactual FPC beneficiary, and enough of its preimage for the other side
 * to re-derive rather than trust. The configure-password hash is deliberately absent — a reader gains
 * nothing from it and it is an offline target against a 31-byte ASCII input.
 */
export interface SharedClaimFpc {
  classId: string;
  salt: string;
  beneficiary: string;
  epoch: number;
  /** The constants ClaimFPC's one-shot `configure` binds, and the fingerprint that gates a rotation. */
  bindingFingerprint: string;
  domainOwner: string;
  accountFactoryImplementation: string;
}

/** App-layer, version-independent deployment. Zeros/empties until the resolver deploy
 * populates them. */
export interface SharedConfig {
  chainId: string;
  accountRegistry: string;
  paymaster: string;
  accountFactory: string;
  resolverProofVerifier: string;
  depositFeeStore: string;
  entryPoint: string;
  /** Linked libraries the env contracts were deployed against (for source verification). */
  sipaFactory: string;
  zkTranscriptLib: string;
  /** Shared L1 handles every version's portal binds to. */
  token: string;
  certManager: string;
  nitroValidator: string;
  ensDomain: string;
  ensNode: string;
  resolverGatewayUrl: string;
  accountServiceUrl: string;
  /** L2 SIPABroadcaster. Env-level because it is one per rollup, not one per release. */
  sipaBroadcaster: string;
  /** The one optional key in the block: envs published before ClaimFPC was derived carry none, and a
   *  zeroed record would advertise an address nothing will ever be deployed at. */
  claimFpc?: SharedClaimFpc;
}

/** The published per-version entry: on-chain tuple + the provenance the deploy can't read from chain. */
export type DeploymentEntry = VersionDeployment & {
  version: string;
  gitSha: string;
  timestamp: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
};

export interface VersionRecord {
  current: DeploymentEntry;
  history: DeploymentEntry[];
}

export interface EnvManifest {
  schemaVersion: '3';
  shared: SharedConfig;
  versions: Record<string, VersionRecord>;
}

/** The keys one publisher owns, when it does not own the whole block. */
export type SharedPatch = Partial<SharedConfig>;

/** Lay a partial publisher's keys over the published block, leaving every key it does not own. */
export function applySharedPatch(existing: SharedConfig, patch: SharedPatch): SharedConfig {
  return { ...existing, ...patch };
}

/** A fully-zeroed shared block — what a freshly-seeded or migrated doc carries before the resolver deploy. */
export function zeroShared(): SharedConfig {
  return {
    chainId: '0',
    accountRegistry: ZERO_ADDRESS,
    paymaster: ZERO_ADDRESS,
    accountFactory: ZERO_ADDRESS,
    resolverProofVerifier: ZERO_ADDRESS,
    depositFeeStore: ZERO_ADDRESS,
    entryPoint: ZERO_ADDRESS,
    sipaFactory: ZERO_ADDRESS,
    zkTranscriptLib: ZERO_ADDRESS,
    token: ZERO_ADDRESS,
    certManager: ZERO_ADDRESS,
    nitroValidator: ZERO_ADDRESS,
    ensDomain: '',
    ensNode: '',
    resolverGatewayUrl: '',
    accountServiceUrl: '',
    sipaBroadcaster: '',
  };
}

const SCHEMA_RELATIVE_PATHS = ['../generated/env-manifest.schema.json'];

export function loadValidator(): ValidateFunction {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  // The schema lives at `src/generated/env-manifest.schema.json`, copied to `dest/generated/` by the
  // build. Resolving relative to this module works for both `dest/lib/*.js` and `dest/deploy/*.js`.
  const base = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of SCHEMA_RELATIVE_PATHS) {
    try {
      return ajv.compile(JSON.parse(readFileSync(path.resolve(base, rel), 'utf8')));
    } catch {
      // try next
    }
  }
  throw new Error(`env-manifest.schema.json not found relative to ${base}.`);
}

function formatErrors(validate: ValidateFunction): string {
  return (validate.errors ?? []).map(e => `  - ${e.instancePath} ${e.message}`).join('\n');
}

/** Validate one deployment entry in isolation — a failure here is easier to debug than in the full doc. */
export function validateDeploymentEntry(validate: ValidateFunction, entry: DeploymentEntry): void {
  const wrapped: EnvManifest = {
    schemaVersion: '3',
    shared: zeroShared(),
    versions: { [entry.version]: { current: entry, history: [] } },
  };
  if (!validate(wrapped)) {
    throw new Error(`Input entry failed schema validation:\n${formatErrors(validate)}`);
  }
}

async function fetchManifest(s3: S3Client, bucket: string, key: string): Promise<EnvManifest> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const parsed = JSON.parse(await res.Body!.transformToString('utf8')) as Partial<EnvManifest>;
    // A conforming v3 object is reused verbatim (preserving the other writer's keys); anything else
    // (a hand-seeded placeholder, an older document) seeds fresh rather than crash.
    if (parsed && parsed.schemaVersion === '3' && parsed.versions) {
      return parsed as EnvManifest;
    }
    console.log('  existing object is not a v3 manifest — seeding a fresh one.');
  } catch (err: unknown) {
    if (!(err instanceof NoSuchKey)) {
      throw err;
    }
    console.log('  no existing object — seeding a fresh manifest.');
  }
  return { schemaVersion: '3', shared: zeroShared(), versions: {} };
}

/**
 * Fold one publish into the document already in S3: `shared` is replaced wholesale by the caller's
 * freshly-read block, and a supplied per-version entry replaces that version's `current`, rolling the
 * prior current into `history`. Re-publishing an identical entry does not grow the history. Every other
 * version is carried through untouched. Pure, so the merge rules are testable without S3.
 */
export function renderManifest(existing: EnvManifest, shared: SharedConfig, entry?: DeploymentEntry): EnvManifest {
  const versions: Record<string, VersionRecord> = { ...existing.versions };
  if (entry) {
    const prior = versions[entry.version];
    versions[entry.version] = {
      current: entry,
      history:
        prior && prior.current.timestamp !== entry.timestamp
          ? [prior.current, ...prior.history]
          : (prior?.history ?? []),
    };
  }
  return { schemaVersion: '3', shared, versions };
}

/** Either the whole block, from a publisher that owns all of it, or the keys a partial publisher owns. */
export type SharedWrite = { shared: SharedConfig } | { sharedPatch: SharedPatch };

/**
 * Fetch `<env>.json`, render the new document over it, validate the full payload, upload, and
 * invalidate CloudFront. Self-heals a legacy doc missing `shared` by seeding zeros, so the
 * required-`shared` schema never rejects a pre-existing object.
 */
export async function publishEnvManifest(
  opts: {
    bucket: string;
    distributionId: string;
    key: string;
    region?: string;
    label?: string;
    /** Present only on a per-version publish. */
    entry?: DeploymentEntry;
  } & SharedWrite,
): Promise<void> {
  const region = opts.region ?? 'us-east-1';
  const credentials = cliCredentialProvider();
  const s3 = new S3Client({ region, credentials });
  const cloudfront = new CloudFrontClient({ region: 'us-east-1', credentials });

  console.log(`Fetching s3://${opts.bucket}/${opts.key}...`);
  const existing = await fetchManifest(s3, opts.bucket, opts.key);
  const shared = 'shared' in opts ? opts.shared : applySharedPatch(existing.shared, opts.sharedPatch);
  const manifest = renderManifest(existing, shared, opts.entry);

  console.log('Validating full manifest payload against schema...');
  const validate = loadValidator();
  if (!validate(manifest)) {
    throw new Error(`Schema validation failed:\n${formatErrors(validate)}`);
  }

  const body = JSON.stringify(manifest, null, 2) + '\n';
  console.log(`Uploading ${body.length} bytes to s3://${opts.bucket}/${opts.key}...`);
  await s3.send(
    new PutObjectCommand({
      Bucket: opts.bucket,
      Key: opts.key,
      Body: body,
      ContentType: 'application/json',
      CacheControl: 'public, max-age=60',
    }),
  );

  console.log(`Invalidating /${opts.key} on CloudFront distribution ${opts.distributionId}...`);
  await cloudfront.send(
    new CreateInvalidationCommand({
      DistributionId: opts.distributionId,
      InvalidationBatch: {
        CallerReference: `${opts.label ?? 'publish'}-${Date.now()}`,
        Paths: { Quantity: 1, Items: [`/${opts.key}`] },
      },
    }),
  );
}
