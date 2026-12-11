import base from '../eslint.config.js';

// External clients build these modules without `@oxide/noir-contracts.js`. See "Bindings-free client modules" in
// AGENTS.md.
const BINDINGS_FREE_MODULES = [
  'src/atlatl/withdrawal_finalization.ts',
  'src/authorization_witness.ts',
  'src/capsules.ts',
  'src/deposit_refund_eligibility.ts',
  'src/l2_operations.ts',
  'src/submitted_withdrawal.ts',
  'src/token_registration.ts',
  'src/verified_deposit.ts',
  'src/withdrawal_recovery.ts',
  'src/withdrawal_in_tx.ts',
];

const BINDINGS_FREE_REASON =
  'External clients build the bindings-free modules without @oxide/noir-contracts.js, with their own bindings. ' +
  'See "Bindings-free client modules" in AGENTS.md.';

export default [
  ...base,
  {
    files: BINDINGS_FREE_MODULES,
    rules: {
      'import-x/no-restricted-paths': [
        'error',
        {
          basePath: import.meta.dirname,
          zones: [
            {
              target: BINDINGS_FREE_MODULES,
              from: ['../noir-contracts.js', 'src/index.ts'],
              message: `Import a bindings-free module, and type each contract handle structurally. ${BINDINGS_FREE_REASON}`,
            },
          ],
        },
      ],
    },
  },
];
