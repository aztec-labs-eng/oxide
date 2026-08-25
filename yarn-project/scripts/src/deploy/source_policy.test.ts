import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  requireCleanDeploymentStart,
  requirePinnedDeploymentSource,
  requireRemoteBuildSource,
} from './source_policy.js';

describe('deployment source policy', () => {
  let repo: string;

  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();

  const commit = (message: string): string => {
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'oxide-source-policy-'));
    git('init', '-q');
    git('config', 'user.email', 'source-policy@example.com');
    git('config', 'user.name', 'Source Policy');
    writeFileSync(path.join(repo, '.gitignore'), 'runtime/\n');
    writeFileSync(path.join(repo, 'source.txt'), 'one\n');
    commit('initial');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('pins a clean starting commit', () => {
    const current = requireCleanDeploymentStart(repo);
    expect(current).toMatchObject({ commit: git('rev-parse', 'HEAD'), digest: current.commit, dirty: false });
  });

  it('allows ignored runtime artifacts', () => {
    mkdirSync(path.join(repo, 'runtime'));
    writeFileSync(path.join(repo, 'runtime', 'plan'), 'generated\n');

    const pinned = requireCleanDeploymentStart(repo).commit;
    expect(requirePinnedDeploymentSource(repo, pinned)).toMatchObject({ commit: pinned, dirty: false });
  });

  it.each([
    ['tracked', () => writeFileSync(path.join(repo, 'source.txt'), 'changed\n')],
    ['unignored', () => writeFileSync(path.join(repo, 'new-source.txt'), 'new\n')],
  ])('rejects %s changes at deployment start', (_kind, change) => {
    change();
    expect(() => requireCleanDeploymentStart(repo)).toThrow(/deployment must start from a clean tree/);
  });

  it('rejects source changes made during the graph walk', () => {
    const pinned = requireCleanDeploymentStart(repo).commit;
    writeFileSync(path.join(repo, 'source.txt'), 'changed\n');
    expect(() => requirePinnedDeploymentSource(repo, pinned)).toThrow(/tree changed after deployment started/);
  });

  it('rejects a clean checkout switched to another commit during the graph walk', () => {
    const pinned = requireCleanDeploymentStart(repo).commit;
    writeFileSync(path.join(repo, 'source.txt'), 'two\n');
    const moved = commit('second');
    expect(moved).not.toBe(pinned);
    expect(() => requirePinnedDeploymentSource(repo, pinned)).toThrow(/checkout is now/);
  });

  it('applies the deployment pin to a coordinator-launched remote build', () => {
    const pinned = requireCleanDeploymentStart(repo).commit;
    writeFileSync(path.join(repo, 'source.txt'), 'changed\n');
    expect(() => requireRemoteBuildSource(repo, pinned)).toThrow(/tree changed after deployment started/);
  });
});
