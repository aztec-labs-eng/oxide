module.exports = {
  extensionsToTreatAsEsm: ['.ts'],
  testRegex: './src/.*\\.test\\.(js|mjs|ts)$',
  rootDir: './src',
  testTimeout: 300000,
  globalSetup: '<rootDir>/anvil_global_setup.ts',
  globalTeardown: '<rootDir>/anvil_global_teardown.ts',
  transform: {
    '^.+\\.tsx?$': ['@swc/jest', {
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: { decoratorVersion: '2022-03' },
      },
    }],
  },
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.[cm]?js$': '$1',
  },
  moduleDirectories: ['node_modules', '<rootDir>/../../node_modules'],
  setupFiles: ['<rootDir>/../../node_modules/@aztec/foundation/src/jest/setup.mjs'],
  setupFilesAfterEnv: [
    '<rootDir>/../../node_modules/@aztec/foundation/src/jest/setupAfterEnv.mjs',
    'jest-extended/all',
  ],
  testEnvironment: '<rootDir>/../../node_modules/@aztec/foundation/src/jest/env.mjs',
};
