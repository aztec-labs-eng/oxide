import base, { buildDirectoryImportPattern } from '../eslint.config.js';

// The enclave is the one package that imports @oxide/oxide-lib-tee.
export default [...base, { rules: { 'no-restricted-imports': ['error', { patterns: [buildDirectoryImportPattern] }] } }];
