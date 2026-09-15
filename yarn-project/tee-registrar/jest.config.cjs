// Minimal jest config, patterned on yarn-project/deploy-lib/jest.config.cjs. `@oxide/deploy-lib`
// resolves to its sources so the handler test needs no build; every deploy-lib module the handler
// imports is replaced with a mock before the handler loads.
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
    '^@oxide/deploy-lib/(.*)\\.js$': '<rootDir>/../../deploy-lib/src/$1',
    '^(\\.{1,2}/.*)\\.[cm]?js$': '$1',
  },
  moduleDirectories: ['node_modules', '<rootDir>/../../node_modules'],
};
