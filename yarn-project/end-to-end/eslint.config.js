import base from '../eslint.config.js';

export default [
  { ignores: ['src/test_utils/rollup/light_node/**'] },
  ...base,
  {
    files: ['**/*.ts'],
    rules: {
      'oxide-custom/file-name-matches-primary-export': 'off',
    },
  },
];
