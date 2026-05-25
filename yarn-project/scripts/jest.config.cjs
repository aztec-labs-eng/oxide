// Mirrors `tee-attestation/jest.config.cjs` — swc transform, `.js` → bare-source rewrite via
// moduleNameMapper, tests run directly against the .ts source (no `tsc` step). `moduleDirectories`
// also resolves hoisted workspace deps (the AWS SDK) from yarn-project/node_modules.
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
  moduleDirectories: ['node_modules', '<rootDir>/../../node_modules'],
};
