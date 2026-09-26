export { type E2ECoverageConfig, type E2ECoverageConfigFile, type ExternalCreate, loadConfig } from './config.js';
export { buildIndex, readIndex, writeIndex } from './index_builder.js';
export type * from './coverage_index.js';
export type * from './l1/index_format.js';
export type * from './l2/l2_format.js';
export { CoverageSession, SHARD_FILES, configureE2ECoverage, coverageSession, flushL2 } from './session.js';
export { wrapAnvil } from './wrap_anvil.js';
