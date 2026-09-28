// The jest config of `test:e2e:coverage`: the e2e config plus the e2e coverage setup file and test environment.
const base = require('./jest.config.cjs');

module.exports = {
  ...base,
  setupFilesAfterEnv: [...base.setupFilesAfterEnv, '<rootDir>/test_utils/e2e_coverage_setup.ts'],
  testEnvironment: '<rootDir>/../e2e_coverage.environment.mjs',
};
