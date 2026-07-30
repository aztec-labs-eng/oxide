import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cliCredentialProvider } from './credentials.js';
import type { EnclaveBuildProvenance, VersionDeployment } from './state.js';

/**
 * The `<env>.json` env-registry document and the read-modify-write publisher both the per-version
 * deploy and the env-level deploy go through. One CloudFront-fronted object per env holds the shared
 * (version-independent) block plus every version's current+history tuple. Two writers (the env step
 * mutates `shared`, the version step mutates `versions`) share this code so they preserve each
 * other's keys; serialize their publishes so a read-modify-write race can't drop one.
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

/** Env-level, version-independent deployment. Zeros/empties until the env deploy populates them. */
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
}

/**
 * How the deployed artifacts were produced. `gitSha` names the source; this names the build, which is
 * what the chain is actually committed to — the portal approves a PCR0, not a commit. Optional so
 * versions published before the deploy recorded it stay valid.
 */
export interface BuildProvenance {
  enclaveBuild?: EnclaveBuildProvenance;
  /** Tool versions on the machine that produced the contracts, circuits, and images, as each reported. */
  toolchain?: Record<string, string>;
}

/** The published per-version entry: on-chain tuple + the provenance the deploy can't read from chain. */
export type DeploymentEntry = VersionDeployment & {
  version: string;
  gitSha: string;
  timestamp: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  provenance?: BuildProvenance;
};

export interface VersionRecord {
  current: DeploymentEntry;
  history: DeploymentEntry[];
}

export interface EnvRegistry {
  schemaVersion: '3';
  shared: SharedConfig;
  versions: Record<string, VersionRecord>;
}

/** A fully-zeroed shared block — what a freshly-seeded or migrated doc carries before the env deploy. */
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
  };
}

const SCHEMA_RELATIVE_PATHS = ['../generated/env-registry.schema.json'];

export function loadValidator(): ValidateFunction {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  // The schema lives at `src/generated/env-registry.schema.json`, copied to `dest/generated/` by the
  // build. Resolving relative to this module works for both `dest/lib/*.js` and `dest/deploy/*.js`.
  const base = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of SCHEMA_RELATIVE_PATHS) {
    try {
      return ajv.compile(JSON.parse(readFileSync(path.resolve(base, rel), 'utf8')));
    } catch {
      // try next
    }
  }
  throw new Error(`env-registry.schema.json not found relative to ${base}.`);
}

function formatErrors(validate: ValidateFunction): string {
  return (validate.errors ?? []).map(e => `  - ${e.instancePath} ${e.message}`).join('\n');
}

/** Validate one deployment entry in isolation — a failure here is easier to debug than in the full doc. */
export function validateDeploymentEntry(validate: ValidateFunction, entry: DeploymentEntry): void {
  const wrapped: EnvRegistry = {
    schemaVersion: '3',
    shared: zeroShared(),
    versions: { [entry.version]: { current: entry, history: [] } },
  };
  if (!validate(wrapped)) {
    throw new Error(`Input entry failed schema validation:\n${formatErrors(validate)}`);
  }
}

async function fetchRegistry(s3: S3Client, bucket: string, key: string): Promise<EnvRegistry> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const parsed = JSON.parse(await res.Body!.transformToString('utf8')) as Partial<EnvRegistry>;
    // A conforming v3 object is reused verbatim (preserving the other writer's keys); anything else
    // (a hand-seeded placeholder, an older document) seeds fresh rather than crash.
    if (parsed && parsed.schemaVersion === '3' && parsed.versions) {
      return parsed as EnvRegistry;
    }
    console.log('  existing object is not a v3 registry — seeding a fresh one.');
  } catch (err: unknown) {
    if (!(err instanceof NoSuchKey)) {
      throw err;
    }
    console.log('  no existing object — seeding a fresh registry.');
  }
  return { schemaVersion: '3', shared: zeroShared(), versions: {} };
}

/**
 * Fetch `<env>.json`, apply `mutate`, validate the full payload, upload, and invalidate CloudFront.
 * Self-heals a legacy doc missing `shared` by seeding zeros, so the required-`shared` schema never
 * rejects a pre-existing object.
 */
export async function publishEnvRegistry(opts: {
  bucket: string;
  distributionId: string;
  key: string;
  region?: string;
  label?: string;
  mutate: (reg: EnvRegistry) => void;
}): Promise<void> {
  const region = opts.region ?? 'us-east-1';
  const credentials = cliCredentialProvider();
  const s3 = new S3Client({ region, credentials });
  const cloudfront = new CloudFrontClient({ region: 'us-east-1', credentials });

  console.log(`Fetching s3://${opts.bucket}/${opts.key}...`);
  const registry = await fetchRegistry(s3, opts.bucket, opts.key);
  if (!registry.shared) {
    registry.shared = zeroShared();
  }
  opts.mutate(registry);

  console.log('Validating full registry payload against schema...');
  const validate = loadValidator();
  if (!validate(registry)) {
    throw new Error(`Schema validation failed:\n${formatErrors(validate)}`);
  }

  const body = JSON.stringify(registry, null, 2) + '\n';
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
