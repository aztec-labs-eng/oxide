import noComments from 'eslint-plugin-no-comments';

import base from '../eslint.config.js';

export default [
  ...base,
  {
    files: ['src/**/*.ts'],
    linterOptions: {
      noInlineConfig: true,
      reportUnusedDisableDirectives: 'error',
    },
    plugins: {
      'no-comments': noComments,
    },
    rules: {
      'no-comments/disallowComments': 'error',
      'no-console': 'error',
      'max-params': ['error', 3],
      'max-lines-per-function': ['error', { max: 40, skipBlankLines: true }],
    },
  },
  {
    files: ['src/**/*.test.ts'],
    rules: {
      'max-params': 'off',
      'max-lines-per-function': 'off',
    },
  },
];
