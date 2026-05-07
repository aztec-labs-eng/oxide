// Minimal jest config. Patterned on yarn-project/end-to-end-oxide/jest.config.cjs but trimmed
// for a pure-library package (no noir/acvm stack). Uses @swc/jest for fast TS transform; the
// foundation setup files initialise globals (e.g. Fr.fromHexString needs no setup, but
// computeSecretHash uses BarretenbergSync which the setup files prepare).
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
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.[cm]?js$': '$1',
  },
  // jest-resolve canonicalises symlinks, so when our `link:` deps from aztec_packages import
  // their own siblings, jest walks up from their real path and never reaches our workspace's
  // node_modules. List those workspace roots explicitly.
  moduleDirectories: [
    'node_modules',
    '<rootDir>/../../node_modules',
    '<rootDir>/../../../aztec_packages/yarn-project/node_modules',
  ],
  setupFiles: ['../../../aztec_packages/yarn-project/foundation/src/jest/setup.mjs'],
  setupFilesAfterEnv: ['../../../aztec_packages/yarn-project/foundation/src/jest/setupAfterEnv.mjs'],
  testEnvironment: '../../../aztec_packages/yarn-project/foundation/src/jest/env.mjs',
};
