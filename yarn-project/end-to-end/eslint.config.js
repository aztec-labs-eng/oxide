import base from '../eslint.config.js';

export default [
  ...base,
  {
    files: ['**/*.ts'],
    rules: {
      'oxide-custom/file-name-matches-primary-export': 'off',
    },
  },
];
