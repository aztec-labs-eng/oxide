import base from '../eslint.config.js';

// The copy runs against a v5 source rollup. A v6 package or another oxide workspace would change its semantics.
export default [
  ...base,
  {
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@oxide/*', '@aztec-labs/*', '@aztec-foundation/*'],
              message: 'v5-source imports only Aztec 5.2.0 packages and its own copied modules.',
            },
          ],
        },
      ],
    },
  },
];
