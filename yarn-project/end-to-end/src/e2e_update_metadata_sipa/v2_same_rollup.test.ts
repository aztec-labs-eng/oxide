import { describeMetadataMigration } from './suite.js';

describeMetadataMigration('e2e_update_metadata_sipa/v2_same_rollup', scenario => scenario.rollup === 'same');
