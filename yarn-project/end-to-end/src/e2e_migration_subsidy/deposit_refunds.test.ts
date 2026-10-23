import { describeMigrationSubsidy } from './suite.js';

describeMigrationSubsidy('e2e_migration_subsidy/deposit_refunds', ['frozen deposit', 'unprocessed deposit'], {
  payoutToken: 'asset',
  withCapCases: false,
});
