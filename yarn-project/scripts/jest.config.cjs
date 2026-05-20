// Minimal jest config for the deploy/ops scripts. Mirrors `l1-contracts/jest.config.cjs`:
// @swc/jest transform with decorator support, ESM `.js`-extension resolution, and the
// hoisted workspace `node_modules` on the resolver path. Only pure helpers under `src/lib`
// are unit-tested here; the deploy entrypoints themselves are exercised by cd-dev + e2e.
module.exports = {
  extensionsToTreatAsEsm: ['.ts'],
  testRegex: './src/.*\\.test\\.(js|mjs|ts)$',
  rootDir: './src',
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
};
