const base = require('./jest.config.cjs');

module.exports = {
  ...base,
  testRegex: './src/.*\\.diag\\.ts$',
  testTimeout: 1_800_000,
};
