import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import type { VersionDeployment } from '@oxide/deploy-lib/state.js';

import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type AjvCtor = new (opts?: { allErrors?: boolean; strict?: boolean }) => {
  compile: (schema: unknown) => ValidateFunction;
};
const Ajv: AjvCtor = ((AjvDefault as { default?: unknown }).default ?? AjvDefault) as AjvCtor;
const addFormats: (ajv: unknown) => void = ((addFormatsDefault as { default?: unknown }).default ??
  addFormatsDefault) as (ajv: unknown) => void;

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export interface SharedClaimFpc {
  classId: string;
  salt: string;
  beneficiary: string;
  epoch: number;
  bindingFingerprint: string;
  domainOwner: string;
  accountFactoryImplementation: string;
}

export interface SharedConfig {
  chainId: string;
  accountRegistry: string;
  paymaster: string;
  accountFactory: string;
  resolverProofVerifier: string;
  depositFeeStore: string;
  entryPoint: string;
  sipaFactory: string;
  zkTranscriptLib: string;
  token: string;
  certManager: string;
  nitroValidator: string;
  ensDomain: string;
  ensNode: string;
  resolverGatewayUrl: string;
  accountServiceUrl: string;
  sipaBroadcaster: string;
  claimFpc?: SharedClaimFpc;
}

export type DeploymentEntry = VersionDeployment & {
  version: string;
  gitSha: string;
  timestamp: string;
  /** The shared broadcaster, dual-published in its legacy per-version position for readers that predate
   *  `shared.sipaBroadcaster`. */
  l2SipaBroadcaster: string;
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

export type SharedPatch = Partial<SharedConfig>;

export function applySharedPatch(existing: SharedConfig, patch: SharedPatch): SharedConfig {
  return { ...existing, ...patch };
}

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
  const base = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of SCHEMA_RELATIVE_PATHS) {
    try {
      return ajv.compile(JSON.parse(readFileSync(path.resolve(base, rel), 'utf8')));
    } catch {
      continue;
    }
  }
  throw new Error(`env-manifest.schema.json not found relative to ${base}.`);
}

function formatErrors(validate: ValidateFunction): string {
  return (validate.errors ?? []).map(e => `  - ${e.instancePath} ${e.message}`).join('\n');
}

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

/** The manifest plus the ETag its content was read at; etag is undefined only when no object exists. */
async function fetchManifest(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<{ manifest: EnvManifest; etag?: string }> {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const parsed = JSON.parse(await res.Body!.transformToString('utf8')) as Partial<EnvManifest>;
    if (parsed && parsed.schemaVersion === '3' && parsed.versions) {
      return { manifest: parsed as EnvManifest, etag: res.ETag };
    }
    console.log('  existing object is not a v3 manifest — seeding a fresh one.');
    return { manifest: { schemaVersion: '3', shared: zeroShared(), versions: {} }, etag: res.ETag };
  } catch (err: unknown) {
    if (!(err instanceof NoSuchKey)) {
      throw err;
    }
    console.log('  no existing object — seeding a fresh manifest.');
  }
  return { manifest: { schemaVersion: '3', shared: zeroShared(), versions: {} } };
}

/** A conditional put lost to a concurrent writer: IfMatch/IfNoneMatch failed (412) or two conditional
 *  writes collided in flight (409). Anything else is a real error. */
function isLostConditionalWrite(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === 'PreconditionFailed' ||
    e.name === 'ConditionalRequestConflict' ||
    e.$metadata?.httpStatusCode === 412 ||
    e.$metadata?.httpStatusCode === 409
  );
}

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

export type SharedWrite = { shared: SharedConfig } | { sharedPatch: SharedPatch };

export async function publishEnvManifest(
  opts: {
    bucket: string;
    distributionId: string;
    key: string;
    region?: string;
    label?: string;
    entry?: DeploymentEntry;
  } & SharedWrite,
): Promise<void> {
  const region = opts.region ?? 'us-east-1';
  const credentials = cliCredentialProvider();
  const s3 = new S3Client({ region, credentials });
  const cloudfront = new CloudFrontClient({ region: 'us-east-1', credentials });

  // Read-merge-write against a shared object: the put is conditional on the ETag the merge read (or on
  // the key being absent), so a concurrent publish loses cleanly and re-merges instead of being dropped.
  const attempts = 3;
  for (let attempt = 1; ; attempt++) {
    console.log(`Fetching s3://${opts.bucket}/${opts.key}...`);
    const { manifest: existing, etag } = await fetchManifest(s3, opts.bucket, opts.key);
    const shared = 'shared' in opts ? opts.shared : applySharedPatch(existing.shared, opts.sharedPatch);
    const manifest = renderManifest(existing, shared, opts.entry);

    console.log('Validating full manifest payload against schema...');
    const validate = loadValidator();
    if (!validate(manifest)) {
      throw new Error(`Schema validation failed:\n${formatErrors(validate)}`);
    }

    const body = JSON.stringify(manifest, null, 2) + '\n';
    console.log(`Uploading ${body.length} bytes to s3://${opts.bucket}/${opts.key}...`);
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: opts.bucket,
          Key: opts.key,
          Body: body,
          ContentType: 'application/json',
          CacheControl: 'public, max-age=60',
          ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }),
        }),
      );
      break;
    } catch (err: unknown) {
      if (!isLostConditionalWrite(err) || attempt >= attempts) {
        throw err;
      }
      console.log(`  a concurrent publish moved the manifest — re-reading (attempt ${attempt + 1}/${attempts}).`);
    }
  }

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
