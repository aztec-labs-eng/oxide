import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  ARTIFACT_ROOT_PLACEHOLDER,
  currentPlatform,
  fetchArtifact,
  parseArtifactManifest,
  runnerSpawnArgs,
  sha256File,
  unpackArtifact,
} from './artifact.js';
import type { PinnedSource } from './source_list.js';

const COMMIT = 'c'.repeat(40);

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    format: 1,
    oxideCommit: COMMIT,
    aztecVersion: '5.2.0',
    protocols: [1],
    platform: currentPlatform(),
    command: ['./bin/node', './runner/main.js'],
    env: { FORGE_BIN: `${ARTIFACT_ROOT_PLACEHOLDER}/toolchain/forge` },
    ...overrides,
  };
}

describe('source artifacts', () => {
  let dir: string;
  let store: string;
  let source: PinnedSource;

  async function pack(name: string, content: Record<string, unknown>): Promise<string> {
    const tree = join(dir, `${name}-tree`);
    await mkdir(join(tree, 'bin'), { recursive: true });
    await writeFile(join(tree, 'artifact.json'), JSON.stringify(content));
    await writeFile(join(tree, 'bin', 'node'), '#!/bin/sh\n');
    const file = `${name}.tar.zst`;
    execFileSync('tar', ['--zstd', '-cf', join(store, file), '-C', tree, '.']);
    return file;
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'migration-artifact-test-'));
    store = join(dir, 'store');
    await mkdir(store);
    const file = await pack('good', manifest());
    source = {
      id: 'test-source',
      kind: 'inter-rollup',
      oxideCommit: COMMIT,
      aztecVersion: '5.2.0',
      protocol: 1,
      portals: ['dai'],
      artifact: { file, sha256: await sha256File(join(store, file)) },
    };
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('unpacks one copy when several callers unpack the same artifact at the same time', async () => {
    const cacheDir = join(dir, 'cache-concurrent');
    const archive = await fetchArtifact(source, { baseUrl: pathToFileURL(store).href, cacheDir });
    const unpacked = await Promise.all([1, 2, 3].map(() => unpackArtifact(source, archive, { cacheDir })));
    expect(new Set(unpacked.map(a => a.root)).size).toBe(1);
    expect((await readdir(cacheDir)).filter(name => name.includes('.staging-'))).toEqual([]);
  });

  it('fetches by digest, unpacks, and builds a runner environment with no host toolchain', async () => {
    const cacheDir = join(dir, 'cache-good');
    const archive = await fetchArtifact(source, { baseUrl: pathToFileURL(store).href, cacheDir });
    expect(archive).toBe(join(cacheDir, `${source.artifact.sha256}.tar.zst`));
    const artifact = await unpackArtifact(source, archive, { cacheDir });
    const spawn = runnerSpawnArgs(artifact, { label: 'test-source', logFile: '/dev/null', homeDir: '/tmp/home' });
    expect(spawn.command).toEqual([join(artifact.root, 'bin/node'), join(artifact.root, 'runner/main.js')]);
    expect(spawn.env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/home',
      TMPDIR: '/tmp/home',
      LANG: 'C.UTF-8',
      FORGE_BIN: join(artifact.root, 'toolchain/forge'),
    });
    // A second run uses the cache and checks the digest again.
    await expect(fetchArtifact(source, { baseUrl: 'file:///nonexistent', cacheDir })).resolves.toBe(archive);
  });

  it('rejects an artifact whose digest differs from the pin', async () => {
    const pinned = { ...source, artifact: { ...source.artifact, sha256: 'f'.repeat(64) } };
    await expect(
      fetchArtifact(pinned, { baseUrl: pathToFileURL(store).href, cacheDir: join(dir, 'cache-bad-digest') }),
    ).rejects.toThrow(/source list pins ffff/);
  });

  it('rejects a missing artifact', async () => {
    const missing = { ...source, artifact: { file: 'missing.tar.zst', sha256: 'e'.repeat(64) } };
    await expect(
      fetchArtifact(missing, { baseUrl: pathToFileURL(store).href, cacheDir: join(dir, 'cache-missing') }),
    ).rejects.toThrow(/ENOENT/);
  });

  it('rejects an artifact built from another commit than the pin', async () => {
    const file = await pack('other-commit', manifest({ oxideCommit: 'd'.repeat(40) }));
    const other = { ...source, artifact: { file, sha256: await sha256File(join(store, file)) } };
    const cacheDir = join(dir, 'cache-other-commit');
    const archive = await fetchArtifact(other, { baseUrl: pathToFileURL(store).href, cacheDir });
    await expect(unpackArtifact(other, archive, { cacheDir })).rejects.toThrow(/built for commit dddd/);
  });

  it.each([
    ['a command that leaves the artifact', { command: ['./../node', './x'] }, /command/],
    ['an absolute command', { command: ['/usr/bin/node', './x'] }, /command/],
    ['an unknown field', { extra: true }, /extra/],
    ['another format', { format: 2 }, /format/],
  ])('rejects a manifest with %s', (_, change, message) => {
    expect(() => parseArtifactManifest(manifest(change))).toThrow(message);
  });
});
