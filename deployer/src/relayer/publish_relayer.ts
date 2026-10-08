import { Buffer32 } from '@aztec/foundation/buffer';
import { Secp256k1Signer } from '@aztec/foundation/crypto/secp256k1-signer';

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { cleanCommit, parseJson, record, requireValue } from '../lib/commands.js';
import { parseRevisionRef, readRecord, s3Store } from '../lib/unit_record.js';
import {
  type Config,
  type Json,
  aws,
  context,
  field,
  outputs,
  outputValues,
  parseReceipts,
  sameReceipts,
} from './common.js';
import {
  publishRelayerReceipt,
  readRelayerCurrent,
  recordedReceipts,
  relayerUnit,
  requireRelayerAnchor,
  resolveReceipts,
} from './relayer_record.js';
import { checkRelayer } from './relayer_runtime.js';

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
  const { requires } = resolveReceipts(store, config.receipts);
  const previous = readRelayerCurrent(store, config.relayer_id);
  requireRelayerAnchor(previous, requires);
  await checkRelayer([ctx.configFile, out, 'sync']);
  const foundation = outputValues(outputs(ctx, 'foundation'));
  const runtime = outputValues(outputs(ctx, 'runtime'));
  const image = record(parseJson(readFileSync(path.join(out, 'relayer-image.json')), 'relayer image'), 'relayer image');
  const sourceCommit = cleanCommit();
  requireValue(image.sourceCommit === sourceCommit, 'relayer image source differs from checkout');
  requireValue(
    runtime.image_uri === image.image &&
      sameReceipts(parseReceipts(runtime.receipts, config.environment), config.receipts) &&
      runtime.deployment_env_manifest_url === (config.deployment_env_manifest_url ?? ''),
    'relayer runtime differs from published image, receipts, or manifest URL',
  );
  publishRelayerReceipt(
    ctx,
    store,
    {
      stage: 'deployed',
      requires,
      deploymentEnvManifestUrl: config.deployment_env_manifest_url ?? null,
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
  const deployedRef =
    current.record.stage === 'deployed'
      ? current.ref
      : parseRevisionRef(current.record.deployed, config.environment, 'relayer').ref;
  const deployed = current.record.stage === 'deployed' ? current.record : readRecord(store, relayerUnit, deployedRef);
  requireValue(
    deployed.stage === 'deployed' &&
      deployed.id === config.relayer_id &&
      sameReceipts(recordedReceipts(deployed), config.receipts),
    'activation receipts differ from the deployed relayer',
  );
  const { requires } = resolveReceipts(store, config.receipts);
  await checkRelayer([ctx.configFile, out, 'submission']);
  const foundation = outputValues(outputs(ctx, 'foundation'));
  const runtime = outputValues(outputs(ctx, 'runtime'));
  const image = record(deployed.image, 'deployed relayer image');
  requireValue(
    runtime.submission_enabled === true &&
      runtime.image_uri === image.image &&
      sameReceipts(parseReceipts(runtime.receipts, config.environment), config.receipts) &&
      runtime.deployment_env_manifest_url === (config.deployment_env_manifest_url ?? '') &&
      String(runtime.payout_token).toLowerCase() === config.payout_token,
    'relayer runtime differs from deployed image, receipts, manifest URL, payout token, or mode',
  );
  publishRelayerReceipt(
    ctx,
    store,
    {
      stage: 'verified',
      requires,
      deployed: deployedRef,
      deploymentEnvManifestUrl: config.deployment_env_manifest_url ?? null,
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
