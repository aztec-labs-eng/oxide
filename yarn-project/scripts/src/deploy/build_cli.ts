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
  const after = computeBuildDigest(REPO_ROOT);
  recordBuild(REPO_ROOT, { ...after, builtAt: new Date().toISOString() });
  log(`\nBuild recorded: ${after.digest}. Deploy with: oxide protocol deploy --env <e> --version <v>`);
}

function record(): void {
  const current = computeBuildDigest(REPO_ROOT);
  recordBuild(REPO_ROOT, { ...current, builtAt: new Date().toISOString() });
  log(`Build recorded: ${current.digest}${current.dirty ? ' (dirty tree)' : ''}`);
}

export function run(argv: readonly string[]): Promise<void> {
  if (argv.includes('--check')) {
    check();
  } else if (argv.includes('--record')) {
    record();
  } else {
    build();
  }
  return Promise.resolve();
}
