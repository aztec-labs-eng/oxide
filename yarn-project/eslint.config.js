// Shared eslint base config for the @oxide/* workspaces. Per-workspace
// `eslint.config.js` files import this and re-export it.
import js from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier/flat';
import importPlugin from 'eslint-plugin-import-x';
import jsdoc from 'eslint-plugin-jsdoc';
import noOnlyTests from 'eslint-plugin-no-only-tests';
import tsdoc from 'eslint-plugin-tsdoc';
import { globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

import fileNameMatchesPrimaryExport from './eslint-rules/file-name-matches-primary-export.js';
import noAsyncDispose from './eslint-rules/no-async-dispose.js';
import noNonPrimitiveInCollections from './eslint-rules/no-non-primitive-in-collections.js';
import noUnsafeBrandedTypeConversion from './eslint-rules/no-unsafe-branded-type-conversion.js';

/** Bans imports from a build directory. */
export const buildDirectoryImportPattern = {
  group: ['dest'],
  message: 'You should not be importing from a build directory. Did you accidentally do a relative import?',
};

/** Bans imports of the enclave package. Only @oxide/tee-enclave imports it, so its `@aztec-labs/*` versions stay in the enclave. */
const enclavePackageImportPattern = {
  group: ['@oxide/oxide-lib-tee', '@oxide/oxide-lib-tee/*'],
  message:
    'Only @oxide/tee-enclave imports @oxide/oxide-lib-tee. Import the module from @oxide/oxide-lib, which compiles its own copy of the enclave code.',
};

export default [
  globalIgnores([
    '**/node_modules/**',
    '**/dest/**',
    '**/dist/**',
    '*.js',
    '**/scripts/**',
    'eslint.config.js',
    'eslint.config.*.js',
    '**/src/abis/**',
    '**/src/oxide_constants.gen.ts',
  ]),
  ...tseslint.config({
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
      importPlugin.flatConfigs.recommended,
      importPlugin.flatConfigs.typescript,
      eslintConfigPrettier,
    ],
    settings: {
      'import-x/resolver': {
        typescript: true,
      },
    },
    languageOptions: {
      parserOptions: {
        projectService: true,
      },
      ecmaVersion: 2025,
      globals: {
        ...globals.node,
      },
    },
    plugins: {
      jsdoc,
      tsdoc,
      'no-only-tests': noOnlyTests,
      importPlugin,
      'oxide-custom': {
        rules: {
          'file-name-matches-primary-export': fileNameMatchesPrimaryExport,
          'no-async-dispose': noAsyncDispose,
          'no-non-primitive-in-collections': noNonPrimitiveInCollections,
          'no-unsafe-branded-type-conversion': noUnsafeBrandedTypeConversion,
        },
      },
    },
    rules: {
      // Disabled rules
      '@typescript-eslint/restrict-template-expressions': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-unsafe-function-type': 'off',
      '@typescript-eslint/prefer-promise-reject-errors': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-empty-function': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      'no-constant-condition': 'off',
      'no-console': 'off',
      // Errors
      'max-len': [
        'error',
        {
          code: 120,
          tabWidth: 2,
          ignoreComments: true,
          ignoreUrls: true,
          ignoreStrings: true,
          ignoreTemplateLiterals: true,
          ignoreRegExpLiterals: true,
        },
      ],
      'import-x/no-cycle': 'error',
      '@typescript-eslint/no-import-type-side-effects': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'require-await': 'error',
      curly: ['error', 'all'],
      camelcase: 'error',
      'import-x/no-relative-packages': 'error',
      'no-restricted-imports': [
        'error',
        {
          patterns: [buildDirectoryImportPattern, enclavePackageImportPattern],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          // Zod parses every element of an array before running the `.length()` check, so a fixed-length
          // `z.array(x).length(n)` on untrusted input (enclave RPC params) is an issue-amplification DoS vector.
          // Use `boundedArray`, which rejects oversized input before parsing elements.
          selector:
            "CallExpression[callee.property.name='length'][callee.object.callee.object.name='z'][callee.object.callee.property.name='array']",
          message: 'Do not chain .length() on z.array(); use boundedArray(el, n, field, { exact: true }) instead.',
        },
        {
          selector: "TSAsExpression[typeAnnotation.typeName.name='Constrained']",
          message: 'Never cast into Constrained<T>. Use a verifier, derive(), or publicInput().',
        },
        {
          selector: "TSTypeAssertion[typeAnnotation.typeName.name='Constrained']",
          message: 'Never cast into Constrained<T>. Use a verifier, derive(), or publicInput().',
        },
        {
          selector: "CallExpression[callee.name='testConstrained']",
          message: 'testConstrained() is for test fixtures only. Use a verifier or publicInput().',
        },
      ],
      'import-x/no-unresolved': 'error',
      'import-x/no-extraneous-dependencies': 'error',
      // this unfortunately doesn't block `fit` and `fdescribe`
      'no-only-tests/no-only-tests': ['error'],
      'oxide-custom/file-name-matches-primary-export': 'error',
      'oxide-custom/no-async-dispose': 'error',
      'oxide-custom/no-non-primitive-in-collections': 'error',
      'oxide-custom/no-unsafe-branded-type-conversion': 'error',
    },
  }),
  {
    files: ['**/*.test.ts'],
    rules: {
      'jsdoc/require-jsdoc': 'off',
      // Same as the base rule minus the testConstrained() ban — tests may build fixtures with it.
      'no-restricted-syntax': [
        'error',
        {
          selector: "TSAsExpression[typeAnnotation.typeName.name='Constrained']",
          message: 'Never cast into Constrained<T>. Use a verifier, derive(), or publicInput().',
        },
        {
          selector: "TSTypeAssertion[typeAnnotation.typeName.name='Constrained']",
          message: 'Never cast into Constrained<T>. Use a verifier, derive(), or publicInput().',
        },
      ],
    },
  },
];
