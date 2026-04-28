module.exports = {
  extensionsToTreatAsEsm: ['.ts'],
  testRegex: './src/.*\\.test\\.(js|mjs|ts)$',
  rootDir: './src',
  testTimeout: 300000,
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
  setupFiles: ['../../../aztec_packages/yarn-project/foundation/src/jest/setup.mjs'],
  setupFilesAfterEnv: [
    '../../../aztec_packages/yarn-project/foundation/src/jest/setupAfterEnv.mjs',
    'jest-extended/all',
  ],
  testEnvironment: '../../../aztec_packages/yarn-project/foundation/src/jest/env.mjs',
};
