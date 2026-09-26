// The jest config of `test:e2e:coverage`: the e2e config, the e2e coverage setup file and test environment, and V8
// coverage of the TS services that the suites load.
//
// jest keeps V8 coverage only for files below `rootDir`, so `rootDir` is yarn-project, and each path that the e2e
// config gives relative to `end-to-end/src` is given again here.
const path = require('node:path');

const base = require('./jest.config.cjs');

/** The build output of the workspaces whose code the TS report measures. */
const TARGETS = [
  'oxide-relayer/dest',
  'resolver-service/dest',
  'oxide-client/dest',
  'oxide-lib/dest',
  'tee-enclave/dest',
  'l1-contracts/dest',
  'resolver-lib/dest',
  'snapshot-service/dest',
  'scripts/dest/lib',
];

/**
 * Generated sources in the targets. A module that imports one runs all of its lines, so they tell nothing about
 * reach and would hide the real numbers of their package.
 */
const GENERATED = ['l1-contracts/dest/abis/**', '**/*.gen.js', '**/generated/**'];

module.exports = {
  ...base,
  rootDir: '..',
  // The targets are roots so that files which no suite loads are in the report with zero lines hit.
  roots: ['<rootDir>/end-to-end/src', ...TARGETS.map(target => `<rootDir>/${target}`)],
  testRegex: '/end-to-end/src/.*\\.test\\.(js|mjs|ts)$',
  moduleDirectories: ['node_modules', '<rootDir>/node_modules'],
  setupFiles: ['<rootDir>/end-to-end/src/test_utils/l1_fee_env.ts'],
  setupFilesAfterEnv: [
    '<rootDir>/node_modules/@aztec/foundation/src/jest/setupAfterEnv.mjs',
    'jest-extended/all',
    '<rootDir>/end-to-end/src/test_utils/e2e_coverage_setup.ts',
  ],
  testEnvironment: '<rootDir>/end-to-end/e2e_coverage.environment.mjs',
  collectCoverage: true,
  coverageProvider: 'v8',
  collectCoverageFrom: [
    ...TARGETS.flatMap(target => [`${target}/**/*.js`, `!${target}/**/*.test.js`]),
    ...GENERATED.map(glob => `!${glob}`),
  ],
  // The source maps take the report from dest/*.js to src/*.ts, and projectRoot makes the paths repo-relative.
  coverageReporters: [['lcovonly', { projectRoot: path.resolve(__dirname, '../..') }]],
  coverageDirectory: path.resolve(process.env.E2E_COVERAGE_DIR ?? 'coverage/shard', 'ts'),
};
