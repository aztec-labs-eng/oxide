import {
  type BuildRecord,
  buildStaleness,
  computeBuildDigest,
  readBuildRecord,
  recordBuild,
} from '@oxide/deploy-lib/build_digest.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../lib/entrypoint.js';

/**
 * The build, as a prerequisite rather than a deploy step. It takes no environment: artifacts are a function
 * of the source, so the same build serves every env, and a deploy consumes the digest instead of triggering
 * a build whose inputs nobody named.
 *
 * The digest is recorded locally and nothing is published under it, so this catches a laptop that edited
 * without rebuilding and nothing else — in CI the same job builds and deploys, so the check always passes.
 *
 *   oxide build           run the build and record what it produced
 *   oxide build --check   report whether the recorded build still matches the tree
 *   oxide build --record  record the tree as built, without building
 *
 * `--record` exists for the dispatcher's cold start, which has to run `repo.sh` from bash before any
 * TypeScript exists to record it. Everywhere else, build and record are one act.
 */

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
  log(`tree    : ${computeBuildDigest(REPO_ROOT).digest}`);
  if (stale) {
    throw new Error(stale);
  }
  log('artifacts match the tree.');
}

function build(): void {
  const current = computeBuildDigest(REPO_ROOT);
  log(`\noxide build: ${current.digest}${current.dirty ? ' (dirty tree)' : ''}\n`);
  const result = spawnSync('bash', [REPO_BUILD], { stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`deploy/build/repo.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
  // Digest again rather than reusing the pre-build value: a build that writes into the tree would otherwise
  // record a digest its own artifacts no longer match.
  const after = computeBuildDigest(REPO_ROOT);
  recordBuild(REPO_ROOT, { ...after, builtAt: new Date().toISOString() });
  log(`\nBuild recorded: ${after.digest}. Deploy with: oxide version deploy --env <e> --version <v>`);
}

function record(): void {
  const current = computeBuildDigest(REPO_ROOT);
  recordBuild(REPO_ROOT, { ...current, builtAt: new Date().toISOString() });
  log(`Build recorded: ${current.digest}${current.dirty ? ' (dirty tree)' : ''}`);
}

function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--check')) {
    check();
  } else if (argv.includes('--record')) {
    record();
  } else {
    build();
  }
  return Promise.resolve();
}

runAsScript(import.meta.url, main);
