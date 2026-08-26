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

export const MANIFEST_SCHEMA_VERSION = '5' as const;
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export type ReleaseNetwork = 'mainnet' | 'testnet';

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
  versionId: string;
  network: ReleaseNetwork;
  createdAt: string;
  gitSha: string;
  artifacts: ReleaseArtifacts;
}

export interface DeploymentDocument {
  schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  versionId: string;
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
  latest: string;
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
  latestChanged: boolean;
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

export function versionIdForVersion(version: string): string {
  if (!/^v[1-9][0-9]*$/.test(version)) {
    throw new Error(`manifest version ID must be vN, got '${version}'`);
  }
  return version;
}

export function releaseNetworkForTier(tier: EnvironmentDocument['tier']): ReleaseNetwork {
  return tier === 'production' ? 'mainnet' : 'testnet';
}

export function manifestKeys(
  environmentId: string,
  releaseNetwork: ReleaseNetwork,
  versionId: string,
  deploymentId: string,
  environmentKey = `${environmentId}.json`,
): ManifestKeys {
  return {
    release: `releases/${releaseNetwork}/${versionId}.json`,
    deployment: `deployments/${environmentId}/${deploymentId}.json`,
    environment: environmentKey,
    latest: `${environmentId}/${versionId}/latest.json`,
  };
}

export function deploymentIdFor(versionId: string, deployedAt: string): string {
  const stamp = deployedAt.replace(/[-:.]/g, '').toLowerCase();
  return `${versionId}-${stamp}`;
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
  versionId: string,
  deploymentId: string,
  now: string,
): EnvironmentDocument {
  if (existing.current[versionId] === deploymentId) {
    return existing;
  }
  const prior = existing.current[versionId];
  const priorHistory = existing.history[versionId] ?? [];
  const history = prior ? [prior, ...priorHistory.filter(id => id !== prior)] : priorHistory;
  return {
    ...existing,
    updatedAt: now,
    current: { ...existing.current, [versionId]: deploymentId },
    history: { ...existing.history, [versionId]: history.filter(id => id !== deploymentId) },
  };
}

export function retireEnvironmentRelease(
  existing: EnvironmentDocument,
  versionId: string,
  now: string,
): EnvironmentDocument {
  const retired = existing.current[versionId];
  if (!retired) {
    return existing;
  }
  const current = { ...existing.current };
  delete current[versionId];
  const priorHistory = existing.history[versionId] ?? [];
  return {
    ...existing,
    updatedAt: now,
    current,
    history: { ...existing.history, [versionId]: [retired, ...priorHistory.filter(id => id !== retired)] },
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
  releaseNetwork: ReleaseNetwork;
  versionId: string;
}): Promise<PublishedManifestDocuments> {
  const s3 = new S3Client({ region: opts.region, credentials: cliCredentialProvider() });
  const keys = manifestKeys(opts.environmentId, opts.releaseNetwork, opts.versionId, opts.deploymentId);
  const storedRelease = await getDocument<ReleaseDocument>(s3, opts.bucket, keys.release);
  if (!storedRelease) {
    throw new Error(`published release is missing at s3://${opts.bucket}/${keys.release}`);
  }
  validateDocument('release', storedRelease.document);
  if (storedRelease.document.versionId !== opts.versionId) {
    throw new Error(
      `published release at ${keys.release} names '${storedRelease.document.versionId}', expected '${opts.versionId}'`,
    );
  }
  if (storedRelease.document.network !== opts.releaseNetwork) {
    throw new Error(
      `published release at ${keys.release} names network '${storedRelease.document.network}', ` +
        `expected '${opts.releaseNetwork}'`,
    );
  }
  const storedDeployment = await getDocument<DeploymentDocument>(s3, opts.bucket, keys.deployment);
  if (!storedDeployment) {
    throw new Error(`published deployment is missing at s3://${opts.bucket}/${keys.deployment}`);
  }
  validateDocument('deployment', storedDeployment.document);
  if (storedDeployment.document.versionId !== opts.versionId) {
    throw new Error(
      `published deployment ${opts.deploymentId} names '${storedDeployment.document.versionId}', ` +
        `expected '${opts.versionId}'`,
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

async function listReleaseDocuments(
  s3: S3Client,
  bucket: string,
  releaseNetwork: ReleaseNetwork,
): Promise<ReleaseDocument[]> {
  const releases: ReleaseDocument[] = [];
  let continuationToken: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: `releases/${releaseNetwork}/`,
        ContinuationToken: continuationToken,
      }),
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
        `release '${release.network}/${release.versionId}' already exists with artifact fingerprint ${actual}; ` +
          `the assembled deployment has ${wantedFingerprint}. Use a new version.`,
      );
    }
    return false;
  }

  const alias = (await listReleaseDocuments(s3, bucket, release.network)).find(
    candidate =>
      candidate.versionId !== release.versionId && releaseFingerprint(candidate.artifacts) === wantedFingerprint,
  );
  if (alias) {
    throw new Error(
      `release artifacts already belong to '${alias.network}/${alias.versionId}'; refusing alias ` +
        `'${release.network}/${release.versionId}'. ` +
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
      (candidate as Partial<ReleaseDocument>).versionId === release.versionId &&
      (candidate as Partial<ReleaseDocument>).network === release.network &&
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
    versionId: string;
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
      observedReleaseCurrent = existing.current[opts.versionId];
    } else if (existing.current[opts.versionId] !== observedReleaseCurrent) {
      throw new Error(
        `concurrent manifest update changed current.${opts.versionId} from ` +
          `${observedReleaseCurrent ?? '(absent)'} to ${existing.current[opts.versionId] ?? '(absent)'}`,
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

/** Keep the convenient mutable alias aligned with the authoritative environment index. Re-reading
 * the index after each conditional write prevents an older concurrent publisher from winning last. */
async function syncLatestDeployment(
  s3: S3Client,
  opts: {
    bucket: string;
    environmentKey: string;
    environmentId: string;
    versionId: string;
    latestKey: string;
    kmsKeyId: string;
  },
): Promise<boolean> {
  let changed = false;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const environment = await getDocument<EnvironmentDocument>(s3, opts.bucket, opts.environmentKey);
    if (!environment) {
      throw new Error(`environment manifest is missing at s3://${opts.bucket}/${opts.environmentKey}`);
    }
    validateDocument('environment', environment.document);
    const deploymentId = environment.document.current[opts.versionId];
    if (!deploymentId) {
      return changed;
    }
    const deploymentKey = `deployments/${opts.environmentId}/${deploymentId}.json`;
    const deployment = await getDocument<DeploymentDocument>(s3, opts.bucket, deploymentKey);
    if (!deployment) {
      throw new Error(`current deployment is missing at s3://${opts.bucket}/${deploymentKey}`);
    }
    validateDocument('deployment', deployment.document);
    if (deployment.document.versionId !== opts.versionId) {
      throw new Error(
        `current deployment ${deploymentId} names '${deployment.document.versionId}', expected '${opts.versionId}'`,
      );
    }

    const latest = await getDocument<DeploymentDocument>(s3, opts.bucket, opts.latestKey);
    const matches = latest && canonicalJson(latest.document) === canonicalJson(deployment.document);
    if (!matches) {
      try {
        await s3.send(
          new PutObjectCommand({
            Bucket: opts.bucket,
            Key: opts.latestKey,
            Body: objectBody(deployment.document),
            ContentType: 'application/json',
            CacheControl: 'no-cache, max-age=0, must-revalidate',
            ...manifestEncryption(opts.kmsKeyId),
            ...(latest?.etag ? { IfMatch: latest.etag } : { IfNoneMatch: '*' }),
          }),
        );
        changed = true;
      } catch (err) {
        if (!isLostConditionalWrite(err) || attempt === 6) {
          throw err;
        }
        continue;
      }
    }

    const confirmed = await getDocument<EnvironmentDocument>(s3, opts.bucket, opts.environmentKey);
    if (confirmed?.document.current[opts.versionId] === deploymentId) {
      return changed;
    }
    console.log(`  current.${opts.versionId} moved concurrently; re-syncing latest alias (${attempt + 1}/6).`);
  }
  throw new Error(`could not stabilize latest alias for ${opts.environmentId}/${opts.versionId}`);
}

async function invalidateDocuments(
  cloudfront: CloudFrontClient,
  distributionId: string,
  keys: string[],
  label: string,
): Promise<void> {
  const paths = [...new Set(keys.map(key => `/${key}`))];
  const response = await cloudfront.send(
    new CreateInvalidationCommand({
      DistributionId: distributionId,
      InvalidationBatch: {
        CallerReference: `${label}-${Date.now()}`,
        Paths: { Quantity: paths.length, Items: paths },
      },
    }),
  );
  const id = response.Invalidation?.Id;
  if (!id) {
    throw new Error(`CloudFront returned no invalidation id for ${paths.join(', ')}`);
  }
  await waitUntilInvalidationCompleted(
    { client: cloudfront, maxWaitTime: 600 },
    { DistributionId: distributionId, Id: id },
  );
}

async function verifyPublicEnvironment(
  url: string,
  versionId: string,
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
        const actual = document.current?.[versionId];
        if (actual === expectedDeploymentId) {
          return;
        }
        last = `current.${versionId} is ${actual ?? '(absent)'}, expected ${expectedDeploymentId ?? '(absent)'}`;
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

async function verifyPublicLatest(url: string, versionId: string, expectedDeploymentId: string): Promise<void> {
  let last = '';
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const separator = url.includes('?') ? '&' : '?';
      const response = await fetch(`${url}${separator}oxide-manifest=${Date.now()}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      last = `HTTP ${response.status}`;
      if (response.ok) {
        const document = (await response.json()) as DeploymentDocument;
        const actualDeploymentId =
          document.versionId && document.deployedAt
            ? deploymentIdFor(document.versionId, document.deployedAt)
            : '(invalid document)';
        if (
          document.schemaVersion === MANIFEST_SCHEMA_VERSION &&
          document.versionId === versionId &&
          actualDeploymentId === expectedDeploymentId
        ) {
          return;
        }
        last = `deployment is ${actualDeploymentId}, expected ${expectedDeploymentId}`;
      }
    } catch (err) {
      last = (err as Error).message;
    }
    if (attempt < 6) {
      await new Promise(resolve => setTimeout(resolve, 5_000));
    }
  }
  throw new Error(`public latest-deployment verification failed at ${url}: ${last}`);
}

export async function publishManifestDocuments(opts: PublishDocumentsOptions): Promise<PublishDocumentsResult> {
  if (opts.release.versionId !== opts.deployment.versionId) {
    throw new Error(
      `release document is '${opts.release.versionId}' but deployment names '${opts.deployment.versionId}'`,
    );
  }
  validateDocument('release', opts.release);
  validateDocument('deployment', opts.deployment);
  const keys = manifestKeys(
    opts.environmentId,
    opts.release.network,
    opts.release.versionId,
    opts.deploymentId,
    opts.environmentKey,
  );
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
    versionId: opts.release.versionId,
    kmsKeyId: opts.kmsKeyId,
    now: opts.deployment.deployedAt,
    mutate: existing =>
      advanceEnvironment(existing, opts.release.versionId, opts.deploymentId, opts.deployment.deployedAt),
  });
  const latestChanged = await syncLatestDeployment(s3, {
    bucket: opts.bucket,
    environmentKey: keys.environment,
    environmentId: opts.environmentId,
    versionId: opts.release.versionId,
    latestKey: keys.latest,
    kmsKeyId: opts.kmsKeyId,
  });

  if (environmentChanged || latestChanged) {
    await invalidateDocuments(
      cloudfront,
      opts.distributionId,
      [...(environmentChanged ? [keys.environment] : []), ...(latestChanged ? [keys.latest] : [])],
      opts.deploymentId,
    );
  }
  if (opts.publicEnvironmentUrl) {
    const latestUrl = new URL(`/${keys.latest}`, opts.publicEnvironmentUrl).toString();
    await Promise.all([
      verifyPublicEnvironment(opts.publicEnvironmentUrl, opts.release.versionId, opts.deploymentId),
      verifyPublicLatest(latestUrl, opts.release.versionId, opts.deploymentId),
    ]);
  }
  return { releaseCreated, deploymentCreated, environmentChanged, latestChanged };
}

export async function retirePublishedRelease(
  opts: ManifestTarget & {
    environmentId: string;
    displayName: string;
    tier: EnvironmentDocument['tier'];
    versionId: string;
    now?: string;
  },
): Promise<boolean> {
  const credentials = cliCredentialProvider();
  const s3 = new S3Client({ region: opts.region, credentials });
  const cloudfront = new CloudFrontClient({ region: 'us-east-1', credentials });
  const key = opts.environmentKey ?? `${opts.environmentId}.json`;
  const now = opts.now ?? new Date().toISOString();
  const changed = await updateEnvironment(s3, {
    bucket: opts.bucket,
    key,
    environmentId: opts.environmentId,
    displayName: opts.displayName,
    tier: opts.tier,
    versionId: opts.versionId,
    kmsKeyId: opts.kmsKeyId,
    now,
    mutate: existing => retireEnvironmentRelease(existing, opts.versionId, now),
  });
  if (changed) {
    await invalidateDocuments(cloudfront, opts.distributionId, [key], `retire-${opts.versionId}`);
  }
  if (opts.publicEnvironmentUrl) {
    // A no-op retirement may legitimately target an environment document that was never published.
    // Once S3 changed, however, a CDN 404 is not proof of retirement: it could hide every other release.
    await verifyPublicEnvironment(opts.publicEnvironmentUrl, opts.versionId, undefined, !changed);
  }
  return changed;
}
