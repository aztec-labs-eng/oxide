import { describeMigrationSubsidy } from './suite.js';

describeMigrationSubsidy('e2e_migration_subsidy/separate_payout_token', ['frozen deposit'], {
  payoutToken: 'separate',
  withCapCases: false,
});
