import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { publishEnvRegistry } from '../lib/env_registry.js';
import { EnvState } from '../lib/env_state.js';

/**
 * One-shot, MANUALLY-run migration: backfill a pre-existing `<env>.json` with a zero-address `shared`
 * block so it validates against the required-`shared` schema. Not part of the orchestrator — run it
 * once per env after deploying the schema change, before the next env/version publish.
 *
 *   node dest/deploy/migrate_env_shared.js --env dev [--bucket <name>] [--cloudfront-distribution-id <id>]
 *
 * The publish helper seeds the zeros when `shared` is absent and re-uploads as-is otherwise, so this
 * is idempotent: re-running it on an already-migrated doc is a no-op overwrite.
 */
export async function run(): Promise<void> {
  const env = parseEnvFlag(process.argv);
  if (!isAwsEnv(env)) {
    throw new Error(`migrate_env_shared: requires an AWS env (dev/staging), got --env ${env}.`);
  }
  const state = EnvState.forEnv(env);
  const key = parseStringFlag(process.argv, 'key') ?? `${env}.json`;
  const bucket = parseStringFlag(process.argv, 'bucket') ?? (await state.envRegistryBucket());
  const distributionId =
    parseStringFlag(process.argv, 'cloudfront-distribution-id') ?? (await state.envRegistryCloudfrontId());

  // No-op mutate: the helper's self-heal seeds a zero `shared` when one is absent.
  await publishEnvRegistry({ bucket, distributionId, key, label: 'migrate-shared', mutate: () => {} });

  console.log(`\nMigrated s3://${bucket}/${key}: ensured a zero-address \`shared\` block is present.`);
}

runAsScript(import.meta.url, run);
