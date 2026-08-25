import {
  type BuildRecord,
  buildStaleness,
  computeBuildDigest,
  readBuildRecord,
  recordBuild,
} from '@oxide/deploy-lib/build_digest.js';
import { parseStringFlag } from '@oxide/deploy-lib/env.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { IMAGES, buildImages, missingImages } from './build_images.js';
import { runRemote } from './remote_build.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const REPO_BUILD = path.join(REPO_ROOT, 'deploy', 'build', 'repo.sh');

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

function describe(record: BuildRecord): string {
  return `${record.digest}${record.dirty ? ' (dirty tree)' : ''}, built ${record.builtAt}`;
}

function check(): void {
  const stale = buildStaleness(REPO_ROOT);
  const recorded = readBuildRecord(REPO_ROOT);
  if (recorded) {
    log(`recorded: ${describe(recorded)}`);
  }
  const current = computeBuildDigest(REPO_ROOT);
  log(`tree    : ${current.digest}`);
  if (stale) {
    throw new Error(stale);
  }
  if (spawnSync('docker', ['version'], { stdio: 'ignore' }).status !== 0) {
    log('artifacts match the tree. (docker unavailable — image artifacts unchecked.)');
    return;
  }
  const missing = missingImages(current.digest);
  if (missing.length > 0) {
    throw new Error(
      `host artifacts match, but image(s) missing: ${missing.join(', ')} — run \`oxide build --images-only\`.`,
    );
  }
  log(`artifacts match the tree, all ${IMAGES.length} images present.`);
}

function buildHost(): BuildRecord {
  const current = computeBuildDigest(REPO_ROOT);
  log(`\noxide build: ${current.digest}${current.dirty ? ' (dirty tree)' : ''}\n`);
  const result = spawnSync('bash', [REPO_BUILD], { stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`deploy/build/repo.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
  // The digest is retaken after the build: repo.sh regenerates tracked codegen outputs, and the
  // images below must be tagged with the digest the tree actually has once artifacts exist.
  const record = { ...computeBuildDigest(REPO_ROOT), builtAt: new Date().toISOString() };
  recordBuild(REPO_ROOT, record);
  return record;
}

async function build(argv: readonly string[]): Promise<void> {
  const only = parseStringFlag(argv, 'only')?.split(',');
  let record: BuildRecord;
  if (argv.includes('--images-only')) {
    const stale = buildStaleness(REPO_ROOT);
    if (stale) {
      throw new Error(`--images-only needs current host artifacts to tag against: ${stale}`);
    }
    record = readBuildRecord(REPO_ROOT)!;
  } else {
    record = buildHost();
    if (argv.includes('--host-only')) {
      log(`\nBuild recorded: ${record.digest}. Images skipped (--host-only).`);
      return;
    }
  }
  await buildImages(REPO_ROOT, record.digest, only);
  log(`\nBuild recorded: ${record.digest}. Deploy with: oxide protocol deploy --env <e> --version <v>`);
}

function record(): void {
  const current = computeBuildDigest(REPO_ROOT);
  recordBuild(REPO_ROOT, { ...current, builtAt: new Date().toISOString() });
  log(`Build recorded: ${current.digest}${current.dirty ? ' (dirty tree)' : ''}`);
}

export function run(argv: readonly string[]): Promise<void> {
  if (argv.includes('--check')) {
    check();
    return Promise.resolve();
  }
  if (argv.includes('--record')) {
    record();
    return Promise.resolve();
  }
  if (argv.includes('--remote')) {
    return runRemote(argv);
  }
  return build(argv);
}
