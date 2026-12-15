// Minimal jest config. Patterned on yarn-project/end-to-end/jest.config.cjs but trimmed
// for a pure-library package (no noir/acvm stack). Uses @swc/jest for fast TS transform.
module.exports = {
  extensionsToTreatAsEsm: ['.ts'],
  testRegex: './src/.*\\.test\\.(js|mjs|ts)$',
  rootDir: './src',
  transform: {
    '^.+\\.tsx?$': [
      '@swc/jest',
      {
        jsc: { parser: { syntax: 'typescript' } },
      },
    ],
  },
  // Refreshes src/tee/, the copy of the oxide-lib-tee sources, so that the tests run the current enclave code.
  globalSetup: '<rootDir>/../scripts/copy_tee_sources.mjs',
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.[cm]?js$': '$1',
  },
  moduleDirectories: ['node_modules', '<rootDir>/../../node_modules'],
  setupFilesAfterEnv: ['<rootDir>/../../node_modules/@aztec-labs/foundation/src/jest/setupAfterEnv.mjs'],
  testEnvironment: '<rootDir>/../../node_modules/@aztec-labs/foundation/src/jest/env.mjs',
};
