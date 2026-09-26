import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { E2ECoverageConfig } from './config.js';
import { type CoverageIndex, INDEX_VERSION } from './coverage_index.js';
import { buildL1Index } from './l1/index_builder.js';
import { buildL2Index } from './l2/l2_index.js';

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function inputsOf(config: E2ECoverageConfig): CoverageIndex['inputs'] {
  const artifacts = (config.l2?.artifacts ?? []).map(path => sha256(readFileSync(path)));
  return {
    forgeCache: sha256(readFileSync(join(config.l1.project, 'cache', 'solidity-files-cache.json'))),
    noirArtifacts: sha256(artifacts.join(',')),
    config: sha256(readFileSync(config.configPath)),
    externalProjects: sha256(
      config.l1.externalProjects
        .map(({ project }) => sha256(readFileSync(join(project, 'cache', 'solidity-files-cache.json'))))
        .join(','),
    ),
  };
}

/** Builds the index from the forge build and the Noir artifacts that the config names. */
export async function buildIndex(config: E2ECoverageConfig): Promise<CoverageIndex> {
  const l2 = await buildL2Index(config);
  const content: Omit<CoverageIndex, 'hash' | 'inputs'> = {
    version: INDEX_VERSION,
    ...buildL1Index(config),
    ...(l2 ? { l2 } : {}),
  };
  return { ...content, hash: sha256(JSON.stringify(content)), inputs: inputsOf(config) };
}

/** Reads an index that the index CLI wrote. */
export function readIndex(path: string): CoverageIndex {
  return JSON.parse(readFileSync(path, 'utf8')) as CoverageIndex;
}

/**
 * Writes the index to `config.index`. Skips the build when the index on disk has this format and came from the same
 * forge cache, Noir artifacts and config, unless `force` is set. Returns the index and whether it was built.
 */
export async function writeIndex(
  config: E2ECoverageConfig,
  force = false,
): Promise<{ index: CoverageIndex; built: boolean }> {
  if (!force && existsSync(config.index)) {
    const current = readIndex(config.index);
    if (current.version === INDEX_VERSION && JSON.stringify(current.inputs) === JSON.stringify(inputsOf(config))) {
      return { index: current, built: false };
    }
  }
  const index = await buildIndex(config);
  mkdirSync(dirname(config.index), { recursive: true });
  writeFileSync(config.index, JSON.stringify(index));
  return { index, built: true };
}
