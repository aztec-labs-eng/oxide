import { afterEach, describe, expect, it } from '@jest/globals';

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { computeBuildDigest } from './build_digest.js';

const roots: string[] = [];

function repo(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'oxide-build-digest-'));
  roots.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  writeFileSync(path.join(root, 'tracked.txt'), 'one\n');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'initial'], { cwd: root });
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('computeBuildDigest', () => {
  it('uses the commit for a clean tree', () => {
    const root = repo();
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();

    expect(computeBuildDigest(root)).toEqual({ digest: commit, commit, dirty: false });
  });

  it('changes when tracked content changes', () => {
    const root = repo();
    const clean = computeBuildDigest(root);
    writeFileSync(path.join(root, 'tracked.txt'), 'two\n');

    const dirty = computeBuildDigest(root);
    expect(dirty.dirty).toBe(true);
    expect(dirty.digest).not.toBe(clean.digest);
  });

  it('changes when untracked content changes', () => {
    const root = repo();
    writeFileSync(path.join(root, 'new-source.ts'), 'export const value = 1;\n');
    const first = computeBuildDigest(root);
    writeFileSync(path.join(root, 'new-source.ts'), 'export const value = 2;\n');

    const second = computeBuildDigest(root);
    expect(first.dirty).toBe(true);
    expect(second.digest).not.toBe(first.digest);
  });
});
