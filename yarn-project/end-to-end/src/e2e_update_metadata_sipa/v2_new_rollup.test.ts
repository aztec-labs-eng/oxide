import { describeMetadataMigration } from './suite.js';

describeMetadataMigration(
  'e2e_update_metadata_sipa/v2_new_rollup',
  scenario => scenario.schema === 'v2' && scenario.rollup === 'new',
);
