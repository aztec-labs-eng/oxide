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
  // jest-resolve canonicalises symlinks, so when `noir_js` (linked from `aztec_packages/`) imports
  // `@aztec/noir-acvm_js`, jest walks up from its real path and never reaches our workspace's
  // `node_modules`. List those workspace roots explicitly so transitive workspace-sibling deps
  // (acvm_js, noirc_abi, noir-types) resolve from wherever they're physically installed.
  moduleDirectories: [
    'node_modules',
    // `oxide_poc/yarn-project/node_modules` — where `link:` deps land for this workspace.
    '<rootDir>/../../node_modules',
    // `aztec_packages/yarn-project/node_modules` — where `noir_js`'s siblings (acvm_js, noirc_abi,
    // noir-types) actually live; jest walks up from `noir_js`'s real path and never reaches these
    // without the explicit hint.
    '<rootDir>/../../../aztec_packages/yarn-project/node_modules',
  ],
  setupFiles: ['../../../aztec_packages/yarn-project/foundation/src/jest/setup.mjs'],
  setupFilesAfterEnv: [
    '../../../aztec_packages/yarn-project/foundation/src/jest/setupAfterEnv.mjs',
    'jest-extended/all',
  ],
  testEnvironment: '../../../aztec_packages/yarn-project/foundation/src/jest/env.mjs',
};
