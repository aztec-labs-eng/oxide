import { describeMetadataMigration } from './suite.js';

describeMetadataMigration('e2e_update_metadata_sipa/current_schema', scenario => scenario.schema === 'current', {
  withRollback: true,
  withRecordFailures: true,
});
