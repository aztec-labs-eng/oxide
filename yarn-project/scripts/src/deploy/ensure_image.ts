import { buildStaleness, readBuildRecord } from '@oxide/deploy-lib/build_digest.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { localImage } from './build_images.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const PUSH_SCRIPT = path.join(REPO_ROOT, 'deploy', 'build', 'push-image.sh');

/**
 * Resolve one build-layer image to a pushed ECR URI, pushing it only when the content tag is not
 * already remote. This is the deploy side's whole contract with the image build: it never builds —
 * a missing or stale image is an instruction to run `oxide build`, not something to fix mid-deploy.
 * `force` re-pushes under a fresh tag, which forces downstream restages of an unchanged image.
 */
export interface EnsuredImage {
  image: string;
  digest: string;
}

export function ensureImageDetails(opts: { name: string; remoteUri: string; force?: boolean }): EnsuredImage {
  const stale = buildStaleness(REPO_ROOT);
  if (stale) {
    throw new Error(stale);
  }
  const digest = readBuildRecord(REPO_ROOT)!.digest;
  const result = spawnSync('bash', [PUSH_SCRIPT], {
    stdio: ['inherit', 'pipe', 'inherit'],
    env: {
      ...process.env,
      LOCAL_IMAGE: localImage(opts.name, digest),
      REMOTE_URI: opts.remoteUri,
      TAG: digest,
      FORCE: opts.force ? 'true' : 'false',
    },
  });
  if (result.status !== 0) {
    throw new Error(
      `build/push-image.sh failed for ${opts.name} (exit ${result.status ?? 'signal ' + result.signal}).`,
    );
  }
  const last = result.stdout
    .toString()
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .pop();
  let parsed: Partial<EnsuredImage>;
  try {
    parsed = JSON.parse(last ?? '') as Partial<EnsuredImage>;
  } catch {
    throw new Error(`build/push-image.sh emitted no JSON result line (got: ${last?.slice(0, 200)})`);
  }
  if (!parsed.image || !/^sha256:[0-9a-f]{64}$/.test(parsed.digest ?? '')) {
    throw new Error('build/push-image.sh result missing image or digest.');
  }
  return parsed as EnsuredImage;
}

export function ensureImage(opts: { name: string; remoteUri: string; force?: boolean }): string {
  return ensureImageDetails(opts).image;
}
