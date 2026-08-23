import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MARKER_REL = path.join('.oxide-build', 'digest.json');

export interface BuildRecord {
  digest: string;
  commit: string;
  dirty: boolean;
  builtAt: string;
}

function git(repoRoot: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

export function computeBuildDigest(repoRoot: string): { digest: string; commit: string; dirty: boolean } {
  const commit = git(repoRoot, ['rev-parse', 'HEAD']);
  const status = git(repoRoot, ['status', '--porcelain', '--untracked-files=no']);
  if (!status) {
    return { digest: commit, commit, dirty: false };
  }
  const h = createHash('sha256').update(commit);
  for (const line of status.split('\n')) {
    const file = line.slice(3).trim();
    h.update(line);
    const abs = path.join(repoRoot, file);
    h.update(existsSync(abs) ? readFileSync(abs) : Buffer.alloc(0));
  }
  return { digest: `${commit}-${h.digest('hex').slice(0, 12)}`, commit, dirty: true };
}

export function recordBuild(repoRoot: string, record: BuildRecord): void {
  const marker = path.join(repoRoot, MARKER_REL);
  mkdirSync(path.dirname(marker), { recursive: true });
  writeFileSync(marker, `${JSON.stringify(record, null, 2)}\n`);
}

export function readBuildRecord(repoRoot: string): BuildRecord | undefined {
  const marker = path.join(repoRoot, MARKER_REL);
  if (!existsSync(marker)) {
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(marker, 'utf8')) as BuildRecord;
  } catch {
    return undefined;
  }
}

export function buildStaleness(repoRoot: string): string | undefined {
  const recorded = readBuildRecord(repoRoot);
  if (!recorded) {
    return 'nothing has been built in this checkout — run `oxide build`.';
  }
  const current = computeBuildDigest(repoRoot);
  if (recorded.digest !== current.digest) {
    return `artifacts are from ${recorded.digest}, the tree is ${current.digest} — re-run \`oxide build\`.`;
  }
  return undefined;
}
