// Inherits upstream's prettier config (singleQuote, trailingComma, printWidth, plugins, etc.) and
// only overrides `importOrder` to slot `@oxide/*` between `@aztec/*` and third-party modules.
const upstream = require('../aztec_packages/yarn-project/foundation/.prettierrc.json');

module.exports = {
  ...upstream,
  importOrder: ['^@aztec/(.*)$', '^@oxide/(.*)$', '<THIRD_PARTY_MODULES>', '^\\./|\\.\\./'],
};
