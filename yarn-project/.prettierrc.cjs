module.exports = {
  singleQuote: true,
  trailingComma: 'all',
  printWidth: 120,
  arrowParens: 'avoid',
  importOrder: ['^@aztec(-labs|-foundation)?/(.*)$', '^@oxide/(.*)$', '<THIRD_PARTY_MODULES>', '^\\./|\\.\\./'],
  importOrderSeparation: true,
  importOrderSortSpecifiers: true,
  importOrderParserPlugins: ['importAssertions', 'typescript', 'decorators', 'explicitResourceManagement'],
  plugins: ['@trivago/prettier-plugin-sort-imports'],
};
