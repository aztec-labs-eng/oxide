import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../../lib/entrypoint.js';
import { type DeploymentEntry, loadValidator, validateDeploymentEntry } from '../../lib/env_manifest.js';
import type { StepOpts } from '../cli_args.js';
import { publishManifest } from './publish_manifest.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

function vkSha256(circuit: 'frozen_notes_refund' | 'frozen_deposit_refund' | 'unprocessed_deposit_refund'): string {
  const vkPath = path.join(REPO_ROOT, 'noir-projects', circuit, 'target', 'keys', 'vk');
  let buf: Buffer;
  try {
    buf = readFileSync(vkPath);
  } catch {
    throw new Error(`VK not found at ${vkPath} — run the build first.`);
  }
  return createHash('sha256').update(buf).digest('hex');
}

function gitHead(): string {
  return execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD']).toString().trim();
}

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? requireFlag('version');
  const state = ProtocolVersionState.forEnv(env, version);

  const gitSha = parseStringFlag(process.argv, 'git-sha') ?? gitHead();
  const frozenNotesRefundVkSha256 =
    parseStringFlag(process.argv, 'frozen-notes-refund-vk-sha256') ?? vkSha256('frozen_notes_refund');
  const frozenDepositRefundVkSha256 =
    parseStringFlag(process.argv, 'frozen-deposit-refund-vk-sha256') ?? vkSha256('frozen_deposit_refund');
  const unprocessedDepositRefundVkSha256 =
    parseStringFlag(process.argv, 'unprocessed-deposit-refund-vk-sha256') ?? vkSha256('unprocessed_deposit_refund');

  const tuple = await state.readDeployment();
  const l2SipaBroadcaster = await ResolverState.forEnv(env).getSipaBroadcaster();
  if (!l2SipaBroadcaster) {
    throw new Error(`no SIPA broadcaster recorded for '${env}' — run the sipa-broadcaster resolver step first.`);
  }
  const entry: DeploymentEntry = {
    version,
    gitSha,
    timestamp: new Date().toISOString(),
    ...tuple,
    l2SipaBroadcaster,
    frozenNotesRefundVkSha256,
    frozenDepositRefundVkSha256,
    unprocessedDepositRefundVkSha256,
  };

  validateDeploymentEntry(loadValidator(), entry);

  await publishManifest({
    env,
    entry,
    key: parseStringFlag(process.argv, 'key'),
    bucket: parseStringFlag(process.argv, 'bucket'),
    distributionId: parseStringFlag(process.argv, 'cloudfront-distribution-id'),
  });
}

function requireFlag(name: string): string {
  const v = parseStringFlag(process.argv, name);
  if (!v) {
    throw new Error(`Missing required --${name} flag`);
  }
  return v;
}

export function preconditions(_opts: StepOpts): Precondition[] {
  const circuits = ['frozen_notes_refund', 'frozen_deposit_refund', 'unprocessed_deposit_refund'] as const;
  return [
    {
      name: 'verification-keys-built',
      producedBy: 'build',
      check: () => {
        const missing = circuits.filter(
          c => !existsSync(path.join(REPO_ROOT, 'noir-projects', c, 'target', 'keys', 'vk')),
        );
        return Promise.resolve(missing.length === 0 ? undefined : `no VK for ${missing.join(', ')} — run the build.`);
      },
    },
  ];
}

runAsScript(import.meta.url, run);
