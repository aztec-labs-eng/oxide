import { describeRefundSubsidy } from './suite.js';

describeRefundSubsidy('e2e_refund_subsidy/deposit_refunds', ['frozen deposit', 'unprocessed deposit'], {
  withSubsidyCases: false,
});
