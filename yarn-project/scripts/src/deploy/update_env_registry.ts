import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { cliCredentialProvider } from '../lib/credentials.js';
import { runAsScript } from '../lib/entrypoint.js';
import { VersionState } from '../lib/state.js';
import type { StepOpts } from './cli_args.js';

// ajv + ajv-formats ship CommonJS default exports; under our TS settings the default-import is
// the actual constructor / function, but TS sometimes wraps it in a synthetic { default: … }
// object depending on the resolved module shape. Unwrap defensively rather than flipping
// esModuleInterop for the whole workspace.
type AjvCtor = new (opts?: { allErrors?: boolean; strict?: boolean }) => {
  compile: (schema: unknown) => ValidateFunction;
};
const Ajv: AjvCtor = ((AjvDefault as { default?: unknown }).default ?? AjvDefault) as AjvCtor;
const addFormats: (ajv: unknown) => void = ((addFormatsDefault as { default?: unknown }).default ??
  addFormatsDefault) as (ajv: unknown) => void;

/**
 * The per-version deploy's env-registry step. Publishes one version's deployment tuple to
 * `<env>.json` in the env-registry bucket (CloudFront-fronted, read-only to the public) under
 * `versions.<version>.current`, preserving the prior `current` in `versions.<version>.history`.
 * Validates against the bundled JSON schema, uploads, then invalidates the CloudFront path.
 *
 * The addresses come from version SSM (written by the earlier deploy steps). The provenance fields
 * the deploy can't read back from chain are derived here: the git sha from `git rev-parse HEAD`, the
 * two escape-door VK sha256s from the built circuit keys, and the env-registry bucket + CloudFront
 * distribution from shared SSM. Each is overridable by the matching flag for local testing:
 *
 *   --env dev --version v4 [--git-sha <40-hex>] [--bucket <name>] [--cloudfront-distribution-id <id>]
 *     [--frozen-notes-escape-door-vk-sha256 <64-hex>] [--frozen-message-escape-door-vk-sha256 <64-hex>]
 *
 * Hard fails on schema-validation errors; never uploads a partial / malformed payload.
 */

/** Repo root, resolved from this module's location (scripts/dest/deploy/*.js → up four). */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/** sha256 (hex) of a built escape-door verification key, for clients to confirm the on-chain
 *  verifier was generated from the shipped circuit. */
function vkSha256(circuit: 'frozen_notes_escape_door' | 'frozen_message_escape_door'): string {
  const vkPath = path.join(REPO_ROOT, 'noir-projects', circuit, 'target', 'keys', 'vk');
  let buf: Buffer;
  try {
    buf = readFileSync(vkPath);
  } catch {
    throw new Error(`VK not found at ${vkPath} — run the build first.`);
  }
  return createHash('sha256').update(buf).digest('hex');
}

/** The deployed commit. */
function gitHead(): string {
  return execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD']).toString().trim();
}

const SCHEMA_RELATIVE_PATHS = ['../generated/env-registry.schema.json'];

interface DeploymentEntry {
  version: string;
  gitSha: string;
  timestamp: string;
  portal: string;
  l2Token: string;
  predicate: string;
  frozenNotesEscapeDoorVerifier: string;
  frozenMessageEscapeDoorVerifier: string;
  unprocessedMessageEscapeDoorVerifier: string;
  certManager: string;
  nitroValidator: string;
  token: string;
  pcr0: string;
  enclaveUrl: string;
  rollupVersion: string;
  frozenNotesEscapeDoorVkSha256: string;
  frozenMessageEscapeDoorVkSha256: string;
}

interface VersionRecord {
  current: DeploymentEntry;
  history: DeploymentEntry[];
}

interface EnvRegistry {
  schemaVersion: '2';
  versions: Record<string, VersionRecord>;
}

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  if (env !== 'dev') {
    throw new Error(`update_env_registry: only --env dev is wired today (got --env ${env}).`);
  }
  const version = opts?.version ?? requireFlag('version');
  const state = VersionState.forDev(version);
  const region = parseStringFlag(process.argv, 'region') ?? 'us-east-1';
  const key = parseStringFlag(process.argv, 'key') ?? `${env}.json`;

  // Provenance fields the deploy can't read back from chain: derived here, overridable by flag.
  const bucket = parseStringFlag(process.argv, 'bucket') ?? (await state.envRegistryBucket());
  const distributionId =
    parseStringFlag(process.argv, 'cloudfront-distribution-id') ?? (await state.envRegistryCloudfrontId());
  const gitSha = parseStringFlag(process.argv, 'git-sha') ?? gitHead();
  const frozenNotesEscapeDoorVkSha256 =
    parseStringFlag(process.argv, 'frozen-notes-escape-door-vk-sha256') ?? vkSha256('frozen_notes_escape_door');
  const frozenMessageEscapeDoorVkSha256 =
    parseStringFlag(process.argv, 'frozen-message-escape-door-vk-sha256') ?? vkSha256('frozen_message_escape_door');

  // The bulk of the entry is the on-chain tuple, read back from version SSM.
  const tuple = await state.readDeployment();
  const entry: DeploymentEntry = {
    version,
    gitSha,
    timestamp: new Date().toISOString(),
    portal: tuple.portal,
    l2Token: tuple.l2Token,
    predicate: tuple.predicate,
    frozenNotesEscapeDoorVerifier: tuple.frozenNotesEscapeDoorVerifier,
    frozenMessageEscapeDoorVerifier: tuple.frozenMessageEscapeDoorVerifier,
    unprocessedMessageEscapeDoorVerifier: tuple.unprocessedMessageEscapeDoorVerifier,
    certManager: tuple.certManager,
    nitroValidator: tuple.nitroValidator,
    token: tuple.token,
    pcr0: tuple.pcr0,
    enclaveUrl: tuple.enclaveUrl,
    rollupVersion: tuple.rollupVersion,
    frozenNotesEscapeDoorVkSha256,
    frozenMessageEscapeDoorVkSha256,
  };

  const validate = loadValidator();
  validateEntry(validate, entry);

  const credentials = cliCredentialProvider();
  const s3 = new S3Client({ region, credentials });
  const cloudfront = new CloudFrontClient({ region: 'us-east-1', credentials });

  console.log(`Fetching s3://${bucket}/${key}...`);
  let registry: EnvRegistry;
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const body = await res.Body!.transformToString('utf8');
    const parsed = JSON.parse(body) as Partial<EnvRegistry>;
    // A conforming v2 object is used as-is; anything else (a hand-seeded placeholder, or an older
    // tag-indexed document) carries nothing to preserve for this versions map, so seed fresh rather
    // than crash. This also tolerates the bootstrap's `{"lanes":{}}`/`{}` placeholder seed.
    if (parsed && parsed.schemaVersion === '2' && parsed.versions) {
      registry = parsed as EnvRegistry;
    } else {
      console.log('  existing object is not a v2 registry — seeding a fresh one.');
      registry = { schemaVersion: '2', versions: {} };
    }
  } catch (err: unknown) {
    if (err instanceof NoSuchKey) {
      console.log('  no existing object — seeding a fresh registry.');
      registry = { schemaVersion: '2', versions: {} };
    } else {
      throw err;
    }
  }

  // Roll the prior current (if any) into history; never delete it (audit trail + rollback context).
  const prior = registry.versions[version];
  const history = prior ? [prior.current, ...prior.history] : [];
  registry.versions[version] = { current: entry, history };

  console.log('Validating full registry payload against schema...');
  if (!validate(registry)) {
    throw new Error(
      `Schema validation failed:\n${(validate.errors ?? []).map(e => `  - ${e.instancePath} ${e.message}`).join('\n')}`,
    );
  }

  const body = JSON.stringify(registry, null, 2) + '\n';
  console.log(`Uploading ${body.length} bytes to s3://${bucket}/${key}...`);
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: 'application/json',
      CacheControl: 'public, max-age=60',
    }),
  );

  console.log(`Invalidating /${key} on CloudFront distribution ${distributionId}...`);
  await cloudfront.send(
    new CreateInvalidationCommand({
      DistributionId: distributionId,
      InvalidationBatch: {
        CallerReference: `${version}-${Date.now()}`,
        Paths: { Quantity: 1, Items: [`/${key}`] },
      },
    }),
  );

  console.log('');
  console.log(`Published versions.${version}.current to s3://${bucket}/${key}.`);
}

function requireFlag(name: string): string {
  const v = parseStringFlag(process.argv, name);
  if (!v) {
    throw new Error(`Missing required --${name} flag`);
  }
  return v;
}

function loadValidator(): ValidateFunction {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(loadSchema());
}

function loadSchema(): unknown {
  // The schema lives at `src/generated/env-registry.schema.json` and is copied to `dest/generated/`
  // by the package's `build` script. Resolving relative to `import.meta.url` works for both the
  // compiled `dest/deploy/*.js` and ts-node-style execution of `src/deploy/*.ts`.
  const base = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of SCHEMA_RELATIVE_PATHS) {
    const candidate = path.resolve(base, rel);
    try {
      return JSON.parse(readFileSync(candidate, 'utf8'));
    } catch {
      // try next
    }
  }
  throw new Error(`env-registry.schema.json not found relative to ${base}. Tried: ${SCHEMA_RELATIVE_PATHS.join(', ')}`);
}

function validateEntry(validate: ValidateFunction, entry: DeploymentEntry): void {
  // Validate one entry in isolation first — a failure here is far easier to debug than one buried
  // inside the full-payload `patternProperties` mismatch.
  const wrapped: EnvRegistry = {
    schemaVersion: '2',
    versions: { [entry.version]: { current: entry, history: [] } },
  };
  if (!validate(wrapped)) {
    throw new Error(
      `Input entry failed schema validation:\n${(validate.errors ?? []).map(e => `  - ${e.instancePath} ${e.message}`).join('\n')}`,
    );
  }
}

runAsScript(import.meta.url, run);
