import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';

import {
  CloudFrontClient,
  CreateInvalidationCommand,
  waitUntilInvalidationCompleted,
} from '@aws-sdk/client-cloudfront';
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type AjvCtor = new (opts?: { allErrors?: boolean; strict?: boolean }) => {
  compile: (schema: unknown) => ValidateFunction;
};
const Ajv: AjvCtor = ((AjvDefault as { default?: unknown }).default ?? AjvDefault) as AjvCtor;
const addFormats: (ajv: unknown) => void = ((addFormatsDefault as { default?: unknown }).default ??
  addFormatsDefault) as (ajv: unknown) => void;

export const MANIFEST_SCHEMA_VERSION = '4' as const;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export interface ClaimFpcManifest {
  classId: string;
  salt: string;
  beneficiary: string;
  epoch: number;
  bindingFingerprint: string;
  domainOwner: string;
  accountFactoryImplementation: string;
}

export interface ReleaseArtifacts {
  l1CreationCodeSha256: {
    portal: string;
    pool: string;
    depositSubsidyManager: string;
    withdrawalSubsidyManager: string;
    operationExecutor: string;
    firstProverProofSubmitter: string;
    fpcFunder: string;
  };
  l2: {
    oxideTokenClassId: string;
    oxideTokenArtifactSha256: string;
  };
  refundCircuits: {
    frozenNotesVkSha256: string;
    frozenDepositVkSha256: string;
    unprocessedDepositVkSha256: string;
  };
  teeApplicationSha256: string;
}

export interface ReleaseDocument {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  releaseId: string;
  createdAt: string;
  gitSha: string;
  artifacts: ReleaseArtifacts;
}

export interface DeploymentDocument {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  releaseId: string;
  chainId: string;
  network: string;
  deployedAt: string;
  gitSha: string;
  buildDigest: string;
  /** The Aztec Registry reported by getNodeInfo(), not Oxide's AccountRegistry. */
  registry: string;
  rollupVersion: string;
  token: string;
  certManager: string;
  nitroValidator: string;
  resolver: {
    ensDomain: string;
    ensNode: string;
    accountRegistry: string;
    paymaster: string;
    accountFactory: string;
    resolverProofVerifier: string;
    depositFeeStore: string;
    entryPoint: string;
    sipaFactory: string;
    zkTranscriptLib: string;
    sipaBroadcaster: string;
    claimFpc: ClaimFpcManifest;
    gatewayUrl: string;
    accountServiceUrl: string;
  };
  l1Contracts: {
    portal: string;
    pool: string;
    depositSubsidyManager: string;
    withdrawalSubsidyManager: string;
    operationExecutor: string;
    firstProverProofSubmitter: string;
    fpcFunder: string;
    fpcBeneficiary: string;
    refundVerifiers: {
      frozenNotes: string;
      frozenDeposit: string;
      unprocessedDeposit: string;
    };
  };
  l2Contracts: { oxideToken: string };
  tee: {
    pcr0: string;
    eifSha256: string;
    rpcUrl: string;
  };
  relayer: { address: string };
}

export interface EnvironmentDocument {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  environmentId: string;
  displayName: string;
  tier: 'development' | 'testnet' | 'production';
  createdAt: string;
  updatedAt: string;
  current: Record<string, string>;
  history: Record<string, string[]>;
}

export interface ManifestKeys {
  release: string;
  deployment: string;
  environment: string;
}

export interface ManifestTarget {
  bucket: string;
  distributionId: string;
  kmsKeyId: string;
  region: string;
  publicEnvironmentUrl?: string;
  environmentKey?: string;
}

export interface PublishDocumentsOptions extends ManifestTarget {
  environmentId: string;
  displayName: string;
  tier: EnvironmentDocument['tier'];
  deploymentId: string;
  release: ReleaseDocument;
  deployment: DeploymentDocument;
}

export interface PublishDocumentsResult {
  releaseCreated: boolean;
  deploymentCreated: boolean;
  environmentChanged: boolean;
}

export interface PublishedManifestDocuments {
  release: ReleaseDocument;
  deployment: DeploymentDocument;
}

/** Every manifest object must name the environment CMK explicitly. Supplying only `aws:kms` makes
 * S3 select `alias/aws/s3`, which CloudFront OAC cannot decrypt. */
export function manifestEncryption(kmsKeyId: string) {
  if (!/^arn:(?:aws|aws-us-gov|aws-cn):kms:[a-z0-9-]+:[0-9]{12}:key\/(?:mrk-)?[0-9a-f-]+$/.test(kmsKeyId)) {
    throw new Error(`manifest KMS key must be a customer-managed key ARN, got '${kmsKeyId}'`);
  }
  return {
    ServerSideEncryption: 'aws:kms' as const,
    SSEKMSKeyId: kmsKeyId,
    BucketKeyEnabled: true,
  };
}

const SCHEMAS = {
  release: '../generated/manifest-release.schema.json',
  deployment: '../generated/manifest-deployment.schema.json',
  environment: '../generated/manifest-environment.schema.json',
} as const;

type DocumentKind = keyof typeof SCHEMAS;

export function loadValidator(kind: DocumentKind): ValidateFunction {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const base = path.dirname(fileURLToPath(import.meta.url));
  const schemaPath = path.resolve(base, SCHEMAS[kind]);
  try {
    return ajv.compile(JSON.parse(readFileSync(schemaPath, 'utf8')));
  } catch (err) {
    throw new Error(`could not load ${kind} manifest schema at ${schemaPath}: ${(err as Error).message}`);
  }
}

function formatErrors(validate: ValidateFunction): string {
  return (validate.errors ?? []).map(e => `  - ${e.instancePath || '/'} ${e.message}`).join('\n');
}

export function validateDocument(kind: DocumentKind, document: unknown): void {
  const validate = loadValidator(kind);
  if (!validate(document)) {
    throw new Error(`${kind} manifest schema validation failed:\n${formatErrors(validate)}`);
  }
}

export function releaseIdForVersion(version: string): string {
  return version.startsWith('oxide-') ? version : `oxide-${version}`;
}

export function manifestKeys(
  environmentId: string,
  releaseId: string,
  deploymentId: string,
  environmentKey = `environments/${environmentId}/environment.json`,
): ManifestKeys {
  return {
    release: `releases/${releaseId}.json`,
    deployment: `environments/${environmentId}/deployments/${deploymentId}.json`,
    environment: environmentKey,
  };
}

export function deploymentIdFor(environmentId: string, releaseId: string, deployedAt: string): string {
  const stamp = deployedAt.replace(/[-:.]/g, '').toLowerCase();
  return `${environmentId}-${releaseId}-${stamp}`;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalValue);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonicalValue(entry)]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

export function releaseFingerprint(artifacts: ReleaseArtifacts): string {
  return createHash('sha256').update(canonicalJson(artifacts)).digest('hex');
}

export function emptyEnvironment(opts: {
  environmentId: string;
  displayName: string;
  tier: EnvironmentDocument['tier'];
  now: string;
}): EnvironmentDocument {
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    environmentId: opts.environmentId,
    displayName: opts.displayName,
    tier: opts.tier,
    createdAt: opts.now,
    updatedAt: opts.now,
    current: {},
    history: {},
  };
}

export function advanceEnvironment(
  existing: EnvironmentDocument,
  releaseId: string,
  deploymentId: string,
  now: string,
): EnvironmentDocument {
  if (existing.current[releaseId] === deploymentId) {
    return existing;
  }
  const prior = existing.current[releaseId];
  const priorHistory = existing.history[releaseId] ?? [];
  const history = prior ? [prior, ...priorHistory.filter(id => id !== prior)] : priorHistory;
  return {
    ...existing,
    updatedAt: now,
    current: { ...existing.current, [releaseId]: deploymentId },
    history: { ...existing.history, [releaseId]: history.filter(id => id !== deploymentId) },
  };
}

export function retireEnvironmentRelease(
  existing: EnvironmentDocument,
  releaseId: string,
  now: string,
): EnvironmentDocument {
  const retired = existing.current[releaseId];
  if (!retired) {
    return existing;
  }
  const current = { ...existing.current };
  delete current[releaseId];
  const priorHistory = existing.history[releaseId] ?? [];
  return {
    ...existing,
    updatedAt: now,
    current,
    history: { ...existing.history, [releaseId]: [retired, ...priorHistory.filter(id => id !== retired)] },
  };
}

interface Stored<T> {
  document: T;
  etag?: string;
}

function isMissingObject(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === 'NoSuchKey' || e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404;
}

function isLostConditionalWrite(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === 'PreconditionFailed' ||
    e.name === 'ConditionalRequestConflict' ||
    e.$metadata?.httpStatusCode === 412 ||
    e.$metadata?.httpStatusCode === 409
  );
}

async function getDocument<T>(s3: S3Client, bucket: string, key: string): Promise<Stored<T> | undefined> {
  try {
    const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const raw = await response.Body!.transformToString('utf8');
    return { document: JSON.parse(raw) as T, etag: response.ETag };
  } catch (err) {
    if (isMissingObject(err)) {
      return undefined;
    }
    throw err;
  }
}

/** Load the exact immutable documents selected by operational state. This deliberately does not
 * resolve through environment.current: publication history and live traffic have separate owners. */
export async function readPublishedManifestDocuments(opts: {
  bucket: string;
  region: string;
  environmentId: string;
  deploymentId: string;
  releaseId: string;
}): Promise<PublishedManifestDocuments> {
  const s3 = new S3Client({ region: opts.region, credentials: cliCredentialProvider() });
  const keys = manifestKeys(opts.environmentId, opts.releaseId, opts.deploymentId);
  const [storedRelease, storedDeployment] = await Promise.all([
    getDocument<ReleaseDocument>(s3, opts.bucket, keys.release),
    getDocument<DeploymentDocument>(s3, opts.bucket, keys.deployment),
  ]);
  if (!storedRelease) {
    throw new Error(`published release is missing at s3://${opts.bucket}/${keys.release}`);
  }
  if (!storedDeployment) {
    throw new Error(`published deployment is missing at s3://${opts.bucket}/${keys.deployment}`);
  }
  validateDocument('release', storedRelease.document);
  validateDocument('deployment', storedDeployment.document);
  if (storedRelease.document.releaseId !== opts.releaseId) {
    throw new Error(
      `published release at ${keys.release} names '${storedRelease.document.releaseId}', expected '${opts.releaseId}'`,
    );
  }
  if (storedDeployment.document.releaseId !== opts.releaseId) {
    throw new Error(
      `published deployment ${opts.deploymentId} names '${storedDeployment.document.releaseId}', ` +
        `expected '${opts.releaseId}'`,
    );
  }
  return { release: storedRelease.document, deployment: storedDeployment.document };
}

function objectBody(document: unknown): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

async function putImmutable(
  s3: S3Client,
  bucket: string,
  key: string,
  kmsKeyId: string,
  document: unknown,
  equivalent: (existing: unknown) => boolean,
): Promise<boolean> {
  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: objectBody(document),
        ContentType: 'application/json',
        CacheControl: 'public, max-age=31536000, immutable',
        ...manifestEncryption(kmsKeyId),
        IfNoneMatch: '*',
      }),
    );
    return true;
  } catch (err) {
    if (!isLostConditionalWrite(err)) {
      throw err;
    }
  }
  const existing = await getDocument<unknown>(s3, bucket, key);
  if (!existing || !equivalent(existing.document)) {
    throw new Error(`immutable manifest conflict at s3://${bucket}/${key}`);
  }
  return false;
}

async function listReleaseDocuments(s3: S3Client, bucket: string): Promise<ReleaseDocument[]> {
  const releases: ReleaseDocument[] = [];
  let continuationToken: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: 'releases/', ContinuationToken: continuationToken }),
    );
    for (const object of page.Contents ?? []) {
      if (!object.Key?.endsWith('.json')) {
        continue;
      }
      const stored = await getDocument<ReleaseDocument>(s3, bucket, object.Key);
      if (stored) {
        validateDocument('release', stored.document);
        releases.push(stored.document);
      }
    }
    continuationToken = page.NextContinuationToken;
  } while (continuationToken);
  return releases;
}

async function ensureRelease(
  s3: S3Client,
  bucket: string,
  key: string,
  kmsKeyId: string,
  release: ReleaseDocument,
): Promise<boolean> {
  const wantedFingerprint = releaseFingerprint(release.artifacts);
  const existing = await getDocument<ReleaseDocument>(s3, bucket, key);
  if (existing) {
    validateDocument('release', existing.document);
    const actual = releaseFingerprint(existing.document.artifacts);
    if (actual !== wantedFingerprint) {
      throw new Error(
        `release '${release.releaseId}' already exists with artifact fingerprint ${actual}; ` +
          `the assembled deployment has ${wantedFingerprint}. Use a new version.`,
      );
    }
    return false;
  }

  const alias = (await listReleaseDocuments(s3, bucket)).find(
    candidate =>
      candidate.releaseId !== release.releaseId && releaseFingerprint(candidate.artifacts) === wantedFingerprint,
  );
  if (alias) {
    throw new Error(
      `release artifacts already belong to '${alias.releaseId}'; refusing alias '${release.releaseId}'. ` +
        `Deploy the existing release label instead.`,
    );
  }

  return putImmutable(
    s3,
    bucket,
    key,
    kmsKeyId,
    release,
    candidate =>
      (candidate as Partial<ReleaseDocument>).releaseId === release.releaseId &&
      releaseFingerprint((candidate as ReleaseDocument).artifacts) === wantedFingerprint,
  );
}

async function updateEnvironment(
  s3: S3Client,
  opts: {
    bucket: string;
    key: string;
    environmentId: string;
    displayName: string;
    tier: EnvironmentDocument['tier'];
    releaseId: string;
    kmsKeyId: string;
    now: string;
    mutate: (existing: EnvironmentDocument) => EnvironmentDocument;
  },
): Promise<boolean> {
  let observedReleaseCurrent: string | undefined;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const stored = await getDocument<EnvironmentDocument>(s3, opts.bucket, opts.key);
    const existing =
      stored?.document ??
      emptyEnvironment({
        environmentId: opts.environmentId,
        displayName: opts.displayName,
        tier: opts.tier,
        now: opts.now,
      });
    if (stored) {
      validateDocument('environment', existing);
      if (existing.environmentId !== opts.environmentId) {
        throw new Error(
          `environment manifest ${opts.key} names '${existing.environmentId}', expected '${opts.environmentId}'`,
        );
      }
    }

    if (attempt === 1) {
      observedReleaseCurrent = existing.current[opts.releaseId];
    } else if (existing.current[opts.releaseId] !== observedReleaseCurrent) {
      throw new Error(
        `concurrent manifest update changed current.${opts.releaseId} from ` +
          `${observedReleaseCurrent ?? '(absent)'} to ${existing.current[opts.releaseId] ?? '(absent)'}`,
      );
    }

    const next = opts.mutate(existing);
    if (next === existing) {
      return false;
    }
    validateDocument('environment', next);
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: opts.bucket,
          Key: opts.key,
          Body: objectBody(next),
          ContentType: 'application/json',
          CacheControl: 'no-cache, max-age=0, must-revalidate',
          ...manifestEncryption(opts.kmsKeyId),
          ...(stored?.etag ? { IfMatch: stored.etag } : { IfNoneMatch: '*' }),
        }),
      );
      return true;
    } catch (err) {
      if (!isLostConditionalWrite(err) || attempt === 4) {
        throw err;
      }
      console.log(`  environment index moved concurrently; re-reading (${attempt + 1}/4).`);
    }
  }
  return false;
}

async function invalidateEnvironment(
  cloudfront: CloudFrontClient,
  distributionId: string,
  key: string,
  label: string,
): Promise<void> {
  const response = await cloudfront.send(
    new CreateInvalidationCommand({
      DistributionId: distributionId,
      InvalidationBatch: {
        CallerReference: `${label}-${Date.now()}`,
        Paths: { Quantity: 1, Items: [`/${key}`] },
      },
    }),
  );
  const id = response.Invalidation?.Id;
  if (!id) {
    throw new Error(`CloudFront returned no invalidation id for /${key}`);
  }
  await waitUntilInvalidationCompleted(
    { client: cloudfront, maxWaitTime: 600 },
    { DistributionId: distributionId, Id: id },
  );
}

async function verifyPublicEnvironment(
  url: string,
  releaseId: string,
  expectedDeploymentId: string | undefined,
  allowMissingDocument = false,
): Promise<void> {
  let last = '';
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const separator = url.includes('?') ? '&' : '?';
      const response = await fetch(`${url}${separator}oxide-manifest=${Date.now()}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      last = `HTTP ${response.status}`;
      if (response.status === 404 && expectedDeploymentId === undefined && allowMissingDocument) {
        return;
      }
      if (response.ok) {
        const document = (await response.json()) as EnvironmentDocument;
        const actual = document.current?.[releaseId];
        if (actual === expectedDeploymentId) {
          return;
        }
        last = `current.${releaseId} is ${actual ?? '(absent)'}, expected ${expectedDeploymentId ?? '(absent)'}`;
      }
    } catch (err) {
      last = (err as Error).message;
    }
    if (attempt < 6) {
      await new Promise(resolve => setTimeout(resolve, 5_000));
    }
  }
  throw new Error(`public environment verification failed at ${url}: ${last}`);
}

export async function publishManifestDocuments(opts: PublishDocumentsOptions): Promise<PublishDocumentsResult> {
  if (opts.release.releaseId !== opts.deployment.releaseId) {
    throw new Error(
      `release document is '${opts.release.releaseId}' but deployment names '${opts.deployment.releaseId}'`,
    );
  }
  validateDocument('release', opts.release);
  validateDocument('deployment', opts.deployment);
  const keys = manifestKeys(opts.environmentId, opts.release.releaseId, opts.deploymentId, opts.environmentKey);
  const credentials = cliCredentialProvider();
  const s3 = new S3Client({ region: opts.region, credentials });
  const cloudfront = new CloudFrontClient({ region: 'us-east-1', credentials });

  const releaseCreated = await ensureRelease(s3, opts.bucket, keys.release, opts.kmsKeyId, opts.release);
  const deploymentCreated = await putImmutable(
    s3,
    opts.bucket,
    keys.deployment,
    opts.kmsKeyId,
    opts.deployment,
    candidate => canonicalJson(candidate) === canonicalJson(opts.deployment),
  );
  const environmentChanged = await updateEnvironment(s3, {
    bucket: opts.bucket,
    key: keys.environment,
    environmentId: opts.environmentId,
    displayName: opts.displayName,
    tier: opts.tier,
    releaseId: opts.release.releaseId,
    kmsKeyId: opts.kmsKeyId,
    now: opts.deployment.deployedAt,
    mutate: existing =>
      advanceEnvironment(existing, opts.release.releaseId, opts.deploymentId, opts.deployment.deployedAt),
  });

  if (environmentChanged) {
    await invalidateEnvironment(cloudfront, opts.distributionId, keys.environment, opts.deploymentId);
  }
  if (opts.publicEnvironmentUrl) {
    await verifyPublicEnvironment(opts.publicEnvironmentUrl, opts.release.releaseId, opts.deploymentId);
  }
  return { releaseCreated, deploymentCreated, environmentChanged };
}

export async function retirePublishedRelease(
  opts: ManifestTarget & {
    environmentId: string;
    displayName: string;
    tier: EnvironmentDocument['tier'];
    releaseId: string;
    now?: string;
  },
): Promise<boolean> {
  const credentials = cliCredentialProvider();
  const s3 = new S3Client({ region: opts.region, credentials });
  const cloudfront = new CloudFrontClient({ region: 'us-east-1', credentials });
  const key = opts.environmentKey ?? `environments/${opts.environmentId}/environment.json`;
  const now = opts.now ?? new Date().toISOString();
  const changed = await updateEnvironment(s3, {
    bucket: opts.bucket,
    key,
    environmentId: opts.environmentId,
    displayName: opts.displayName,
    tier: opts.tier,
    releaseId: opts.releaseId,
    kmsKeyId: opts.kmsKeyId,
    now,
    mutate: existing => retireEnvironmentRelease(existing, opts.releaseId, now),
  });
  if (changed) {
    await invalidateEnvironment(cloudfront, opts.distributionId, key, `retire-${opts.releaseId}`);
  }
  if (opts.publicEnvironmentUrl) {
    // A no-op retirement may legitimately target an environment document that was never published.
    // Once S3 changed, however, a CDN 404 is not proof of retirement: it could hide every other release.
    await verifyPublicEnvironment(opts.publicEnvironmentUrl, opts.releaseId, undefined, !changed);
  }
  return changed;
}
