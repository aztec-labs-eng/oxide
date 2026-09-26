import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A create that no forge artifact matches, but that the suites deploy on purpose. */
export interface ExternalCreate {
  /** The code hash that an unmatched create reports: keccak256 of the initcode without constructor arguments. */
  codeHash: string;
  /** Why the suites deploy this code. */
  reason: string;
}

/** A forge project whose contracts the suites deploy on purpose, for example the Aztec L1 contracts. */
export interface ExternalProject {
  /** The forge project directory, with its `cache` and artifacts. */
  project: string;
  /** Why the suites deploy its contracts. */
  reason: string;
}

/**
 * The shape of `e2e-coverage.config.json`. `root` is relative to the config file. All other paths are relative to
 * `root`, except the L1 globs, which are relative to the forge project.
 */
export interface E2ECoverageConfigFile {
  /** The repository root. Report paths and unit ids are relative to it. */
  root: string;
  /** The gap list. */
  gaps: string;
  /** Where the index CLI writes the index. */
  index: string;
  l1: {
    /** The forge project directory. */
    project: string;
    /** Globs of the production sources. Only artifacts from these sources give anchors and hits. */
    sources: string[];
    /** Globs of the sources whose functions are measured. */
    include: string[];
    exclude?: string[];
    externalCreates?: ExternalCreate[];
    externalProjects?: ExternalProject[];
    /** The time limit for tracing all L1 blocks of one test file. */
    flushBudgetMs?: number;
  };
  l2?: {
    /** The compiled Noir contract artifacts whose entrypoints are measured. */
    artifacts: string[];
    /** The suites that start no Aztec node, so they have no L2 data. */
    notApplicable?: string[];
  };
}

/** A loaded config with absolute paths. */
export interface E2ECoverageConfig {
  configPath: string;
  root: string;
  gaps: string;
  index: string;
  l1: {
    project: string;
    sources: string[];
    include: string[];
    exclude: string[];
    externalCreates: ExternalCreate[];
    externalProjects: ExternalProject[];
    flushBudgetMs: number;
  };
  l2?: {
    artifacts: string[];
    notApplicable: string[];
  };
}

const DEFAULT_FLUSH_BUDGET_MS = 20 * 60 * 1000;

/** Reads the config file at `path` and resolves its paths. */
export function loadConfig(path: string | URL): E2ECoverageConfig {
  const configPath = typeof path === 'string' ? resolve(path) : fileURLToPath(path);
  const file = JSON.parse(readFileSync(configPath, 'utf8')) as E2ECoverageConfigFile;
  const root = resolve(dirname(configPath), file.root);
  return {
    configPath,
    root,
    gaps: resolve(root, file.gaps),
    index: resolve(root, file.index),
    l1: {
      project: resolve(root, file.l1.project),
      sources: file.l1.sources,
      include: file.l1.include,
      exclude: file.l1.exclude ?? [],
      externalCreates: (file.l1.externalCreates ?? []).map(c => ({ ...c, codeHash: c.codeHash.toLowerCase() })),
      externalProjects: (file.l1.externalProjects ?? []).map(p => ({ ...p, project: resolve(root, p.project) })),
      flushBudgetMs: file.l1.flushBudgetMs ?? DEFAULT_FLUSH_BUDGET_MS,
    },
    l2: file.l2 && {
      artifacts: file.l2.artifacts.map(artifact => resolve(root, artifact)),
      notApplicable: file.l2.notApplicable ?? [],
    },
  };
}
