module.exports = {
  extensionsToTreatAsEsm: ['.ts'],
  testRegex: './src/.*\\.test\\.(js|mjs|ts)$',
  rootDir: './src',
  testTimeout: 300000,
  transform: {
    '^.+\\.tsx?$': [
      '@swc/jest',
      {
        jsc: {
          parser: { syntax: 'typescript', decorators: true },
          transform: { decoratorVersion: '2022-03' },
        },
      },
    ],
  },
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.[cm]?js$': '$1',
  },
  moduleDirectories: ['node_modules', '<rootDir>/../../node_modules'],
  setupFiles: ['<rootDir>/test_utils/l1_fee_env.ts'],
  setupFilesAfterEnv: [
    '<rootDir>/../../node_modules/@aztec-labs/foundation/src/jest/setupAfterEnv.mjs',
    'jest-extended/all',
  ],
  testEnvironment: '<rootDir>/../../node_modules/@aztec-labs/foundation/src/jest/env.mjs',
};
