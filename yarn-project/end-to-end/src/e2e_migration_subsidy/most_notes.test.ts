import { describeMigrationSubsidy } from './suite.js';

describeMigrationSubsidy('e2e_migration_subsidy/most_notes', ['frozen notes, most notes'], {
  payoutToken: 'asset',
  withCapCases: true,
});
