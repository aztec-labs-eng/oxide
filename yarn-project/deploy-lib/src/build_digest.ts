import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The build's identity. Artifacts are a function of the source that produced them, so the source gets a name
 * and the deploy consumes that name instead of triggering a build and hoping the working tree agreed.
 *
 * A clean tree digests to its commit. A dirty one digests to the commit plus a hash of what differs, so a
 * laptop's uncommitted edit is a different build rather than the same one — which is the case that made
 * "deploy version v1" mean two things.
 *
 * Know what this is not. It answers "has the source moved since the last build?", and nothing else: it never
 * inspects an artifact, so deleting `out/` leaves the check passing. And it cannot fail in CI, where one job
 * builds and deploys the same clone minutes apart. It is a laptop guard, plus the seam that publishing
 * artifacts under the digest would need.
 */

/** Where the last build records itself. Gitignored: it describes this checkout, not the repo. */
const MARKER_REL = path.join('.oxide-build', 'digest.json');

export interface BuildRecord {
  /** Content digest of the source the artifacts were built from. */
  digest: string;
  commit: string;
  /** True when the tree had uncommitted changes, so the digest covers them too. */
  dirty: boolean;
  builtAt: string;
}

function git(repoRoot: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

/**
 * Digest the source a build would consume. `git status --porcelain` names every path that differs from the
 * index or HEAD; hashing the paths *and* their contents is what makes an edit-then-revert digest back to the
 * clean value rather than to a third thing.
 */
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

/** What the last build recorded here, or undefined when nothing has built in this checkout. */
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

/**
 * Why the recorded build cannot serve the current source, or undefined when it can. Reported by preflight, so
 * a stale artifact is a line in the plan rather than a contract deployed from code nobody is looking at.
 */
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
