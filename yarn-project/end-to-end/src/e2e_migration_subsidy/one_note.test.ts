import { describeMigrationSubsidy } from './suite.js';

describeMigrationSubsidy('e2e_migration_subsidy/one_note', ['frozen notes, one note'], {
  payoutToken: 'asset',
  withCapCases: false,
});
