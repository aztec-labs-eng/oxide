import { Buffer32 } from '@aztec/foundation/buffer';
import { Secp256k1Signer } from '@aztec/foundation/crypto/secp256k1-signer';

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { cleanCommit, parseJson, record, requireValue } from '../lib/commands.js';
import { s3Store } from '../lib/unit_record.js';
import { deployEnvironment } from '../lib/environment.js';
import {
  type Config,
  type Json,
  aws,
  context,
  field,
  outputs,
  outputValues,
} from './common.js';
import {
  publishRelayerReceipt,
  readRelayerCurrent,
  deployedRelayer,
  requireRelayerAnchor,
} from './relayer_record.js';
import { checkRelayer } from './relayer_runtime.js';

function runtimePolicyMatches(runtime: Json, config: Config): boolean {
  const policy = record(runtime.policy, 'runtime policy');
  return JSON.stringify(policy.payoutTokens ?? null) === JSON.stringify(config.policy.payoutTokens ?? null) &&
    JSON.stringify(policy.excludePortals ?? null) === JSON.stringify(config.policy.excludePortals ?? null);
}

// The address the relayer signs L1 transactions with, derived from its seeded key so operators can fund it.
function signerAddress(config: Config, foundation: Json): string {
  const arn = field(record(foundation.secret_arns, 'secret ARNs')['l1-private-key'], 'signer ARN');
  const secret = aws(config, ['secretsmanager', 'get-secret-value', '--secret-id', arn]);
  const key = field(secret.SecretString, 'relayer L1 private key', /^(0x)?[a-fA-F0-9]{64}$/);
  return new Secp256k1Signer(Buffer32.fromString(key.startsWith('0x') ? key : `0x${key}`)).address
    .toString()
    .toLowerCase();
}

export async function publishDeployedRelayer(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_publish_deployed CONFIG_JSON OUT_DIR');
  const { config, out } = ctx;
  const store = s3Store(config.catalog_bucket, config.environment);
  const previous = readRelayerCurrent(store, config.relayer_id);
  requireRelayerAnchor(previous, deployEnvironment(config.environment).chain.chainId, config.rollup_version);
  await checkRelayer([ctx.configFile, out, 'sync']);
  const foundation = outputValues(outputs(ctx, 'foundation'));
  const runtime = outputValues(outputs(ctx, 'runtime'));
  const image = record(parseJson(readFileSync(path.join(out, 'relayer-image.json')), 'relayer image'), 'relayer image');
  const sourceCommit = cleanCommit();
  requireValue(image.sourceCommit === sourceCommit, 'relayer image source differs from checkout');
  requireValue(
    runtime.image_uri === image.image &&
      runtime.manifest_url === config.manifest_url &&
      runtime.portal === config.portal &&
      runtime.rollup_version === config.rollup_version &&
      runtimePolicyMatches(runtime, config),
    'relayer runtime differs from published image, manifest, Portal, L2, or policy',
  );
  publishRelayerReceipt(
    ctx,
    store,
    {
      stage: 'deployed',
      requires: {},
      l1ChainId: deployEnvironment(config.environment).chain.chainId,
      majorVersion: config.major_version,
      manifestUrl: config.manifest_url,
      portal: config.portal,
      rollupVersion: config.rollup_version,
      policy: config.policy,
      sourceCommit,
      image,
      foundation,
      runtime,
      submissionEnabled: runtime.submission_enabled === true,
      checkedAt: new Date().toISOString(),
    },
    previous,
  );
}

export async function publishVerifiedRelayer(args: string[]): Promise<void> {
  const ctx = context(args, 'relayer_publish_verified CONFIG_JSON OUT_DIR');
  const { config, out } = ctx;
  const store = s3Store(config.catalog_bucket, config.environment);
  const current = readRelayerCurrent(store, config.relayer_id);
  requireValue(current, 'relayer activation requires a deployed relayer receipt');
  const { ref: deployedRef, record: deployed } = deployedRelayer(store, config.relayer_id);
  requireValue(deployed.majorVersion === config.major_version && deployed.portal === config.portal &&
    deployed.rollupVersion === config.rollup_version && deployed.manifestUrl === config.manifest_url &&
    JSON.stringify(deployed.policy) === JSON.stringify(config.policy),
    'activation config differs from the deployed relayer');
  const servedPortals = await checkRelayer([ctx.configFile, out, 'submission']);
  const foundation = outputValues(outputs(ctx, 'foundation'));
  const runtime = outputValues(outputs(ctx, 'runtime'));
  const image = record(deployed.image, 'deployed relayer image');
  requireValue(
    runtime.submission_enabled === true &&
      runtime.image_uri === image.image &&
      runtime.manifest_url === config.manifest_url && runtime.portal === config.portal &&
      runtime.rollup_version === config.rollup_version && runtimePolicyMatches(runtime, config),
    'relayer runtime differs from deployed image, manifest, Portal, L2, policy, or mode',
  );
  publishRelayerReceipt(
    ctx,
    store,
    {
      stage: 'verified',
      requires: {},
      l1ChainId: deployEnvironment(config.environment).chain.chainId,
      majorVersion: config.major_version,
      manifestUrl: config.manifest_url,
      portal: config.portal,
      rollupVersion: config.rollup_version,
      policy: config.policy,
      servedPortals,
      deployed: deployedRef,
      sourceCommit: cleanCommit(),
      signerAddress: signerAddress(config, foundation),
      image,
      foundation,
      runtime,
      readiness: { submission: true, checkedAt: new Date().toISOString() },
    },
    current,
  );
}
