// Mirrors `end-to-end-oxide/jest.config.cjs` — same swc transform, same `.js` → bare-source
// rewrite via moduleNameMapper. Tests run directly against the .ts source; no `tsc` step.
module.exports = {
  extensionsToTreatAsEsm: ['.ts'],
  testRegex: './src/.*\\.test\\.(js|mjs|ts)$',
  rootDir: './src',
  transform: {
    '^.+\\.tsx?$': ['@swc/jest', {
      jsc: {
        parser: { syntax: 'typescript' },
      },
    }],
  },
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.[cm]?js$': '$1',
  },
};
