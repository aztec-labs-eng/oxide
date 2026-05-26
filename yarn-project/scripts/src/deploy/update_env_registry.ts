import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import AjvDefault, { type ValidateFunction } from 'ajv';
import addFormatsDefault from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';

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
 * cd-dev's `update-env-registry` step. Appends a per-tag deployment tuple to `<env>.json` in the
 * env-registry bucket (CloudFront-fronted, read-only to the public), validates the result against
 * the bundled JSON schema, uploads, then invalidates the matching CloudFront path.
 *
 * Invocation:
 *
 *   yarn workspace @oxide/scripts deploy:update-env-registry --env dev \
 *     --bucket oxide-env-registry-dev \
 *     --cloudfront-distribution-id E123ABC \
 *     --tag dev-2026.05.19 \
 *     --git-sha 1f67dd8aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
 *     --portal 0x… \
 *     --l2-token 0x… \
 *     --predicate 0x… \
 *     --frozen-notes-escape-door-verifier 0x… \
 *     --frozen-message-escape-door-verifier 0x… \
 *     --cert-manager 0x… \
 *     --nitro-validator 0x… \
 *     --token 0x… \
 *     --pcr0 abcd…(96 hex) \
 *     --eif-sha256 abcd…(64 hex) \
 *     --rollup-version 4127419662 \
 *     --frozen-notes-escape-door-vk-sha256 abcd…(64 hex) \
 *     --frozen-message-escape-door-vk-sha256 abcd…(64 hex)
 *
 * Hard fails on schema-validation errors (invalid input or invalid resulting document); never
 * uploads a partial / malformed payload.
 */

const SCHEMA_RELATIVE_PATHS = ['../generated/env-registry.schema.json'];

interface DeploymentEntry {
  tag: string;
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
  eifSha256: string;
  rollupVersion: string;
  frozenNotesEscapeDoorVkSha256: string;
  frozenMessageEscapeDoorVkSha256: string;
}

interface EnvRegistry {
  schemaVersion: '1';
  current: string;
  deployments: Record<string, DeploymentEntry>;
}

async function main() {
  const env = parseEnvFlag(process.argv);
  if (env !== 'dev') {
    throw new Error(`update_env_registry: only --env dev is wired today (got --env ${env}).`);
  }

  const bucket = requireFlag('bucket');
  const distributionId = requireFlag('cloudfront-distribution-id');
  const region = parseStringFlag(process.argv, 'region') ?? 'us-east-1';
  const key = parseStringFlag(process.argv, 'key') ?? `${env}.json`;

  const entry: DeploymentEntry = {
    tag: requireFlag('tag'),
    gitSha: requireFlag('git-sha'),
    timestamp: new Date().toISOString(),
    portal: requireFlag('portal'),
    l2Token: requireFlag('l2-token'),
    predicate: requireFlag('predicate'),
    frozenNotesEscapeDoorVerifier: requireFlag('frozen-notes-escape-door-verifier'),
    frozenMessageEscapeDoorVerifier: requireFlag('frozen-message-escape-door-verifier'),
    unprocessedMessageEscapeDoorVerifier: requireFlag('unprocessed-message-escape-door-verifier'),
    certManager: requireFlag('cert-manager'),
    nitroValidator: requireFlag('nitro-validator'),
    token: requireFlag('token'),
    pcr0: requireFlag('pcr0'),
    eifSha256: parseStringFlag(process.argv, 'eif-sha256') ?? '',
    rollupVersion: requireFlag('rollup-version'),
    frozenNotesEscapeDoorVkSha256: requireFlag('frozen-notes-escape-door-vk-sha256'),
    frozenMessageEscapeDoorVkSha256: requireFlag('frozen-message-escape-door-vk-sha256'),
  };

  const validate = loadValidator();

  // Pre-validate the standalone entry too, surfaces a bad input before we round-trip through S3.
  validateDeployment(validate, entry);

  const s3 = new S3Client({ region });
  const cloudfront = new CloudFrontClient({ region: 'us-east-1' });

  console.log(`Fetching s3://${bucket}/${key}...`);
  let registry: EnvRegistry;
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const body = await res.Body!.transformToString('utf8');
    const parsed = JSON.parse(body) as Partial<EnvRegistry>;
    // An object that predates this schema (e.g. a hand-seeded placeholder without a `deployments`
    // map) carries no deployments to preserve, so treat it like a missing object and seed fresh
    // rather than crashing on `registry.deployments[...]`. A conforming object is used as-is.
    if (parsed && typeof parsed === 'object' && parsed.deployments) {
      registry = parsed as EnvRegistry;
    } else {
      console.log('  existing object predates the registry schema — seeding a fresh registry.');
      registry = { schemaVersion: '1', current: entry.tag, deployments: {} };
    }
  } catch (err: unknown) {
    if (err instanceof NoSuchKey) {
      console.log('  no existing object — seeding a fresh registry.');
      registry = { schemaVersion: '1', current: entry.tag, deployments: {} };
    } else {
      throw err;
    }
  }

  // Append-only: never delete prior entries. If the same tag is somehow being re-deployed,
  // overwriting is the right call (cd-dev concurrency: false prevents two writers racing on the
  // same tag).
  if (registry.deployments[entry.tag]) {
    console.log(`  overwriting existing entry for ${entry.tag} (re-deploy)`);
  }
  registry.deployments[entry.tag] = entry;
  registry.current = entry.tag;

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
        // CallerReference must be unique per request; use the tag plus timestamp so a retried
        // invocation against the same tag gets a fresh reference instead of failing with the
        // SDK's "duplicate caller reference" error.
        CallerReference: `${entry.tag}-${Date.now()}`,
        Paths: { Quantity: 1, Items: [`/${key}`] },
      },
    }),
  );

  console.log('');
  console.log(`::oxide-env-registry-output::${JSON.stringify({ bucket, key, tag: entry.tag })}`);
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
  const schema = loadSchema();
  return ajv.compile(schema);
}

function loadSchema(): unknown {
  // The schema lives at `src/generated/env-registry.schema.json` and is copied to
  // `dest/generated/` by the package's `build` script. Resolving relative to `import.meta.url`
  // works for both the compiled `dest/deploy/*.js` (→ `dest/generated/*.json`) and ts-node-style
  // execution of `src/deploy/*.ts` (→ `src/generated/*.json`).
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

function validateDeployment(validate: ValidateFunction, entry: DeploymentEntry): void {
  // Pull the deployment-shape subschema out of the top-level schema so we can validate one entry
  // in isolation. This is a defensive check — the full-payload validation later would also catch
  // a malformed `entry`, but failing on the pre-check is much easier to debug than a failure
  // buried inside a `patternProperties` mismatch.
  const wrapped: EnvRegistry = {
    schemaVersion: '1',
    current: entry.tag,
    deployments: { [entry.tag]: entry },
  };
  if (!validate(wrapped)) {
    throw new Error(
      `Input entry failed schema validation:\n${(validate.errors ?? []).map(e => `  - ${e.instancePath} ${e.message}`).join('\n')}`,
    );
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
