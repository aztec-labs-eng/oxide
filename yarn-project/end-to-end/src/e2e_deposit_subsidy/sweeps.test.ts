import { GAS_LADDER } from '../test_utils/gas_ladder.js';
import { CORNER_RUNG, describeDepositSubsidy } from './suite.js';

/**
 * The rungs that check what the relayer does, not where the subsidy is live: the quiet rung, and the rungs that move the
 * base fee between the relayer's quote and its transaction.
 */
const RELAYER_RUNGS = GAS_LADDER.filter(({ belowSubsidyRange, step }) => belowSubsidyRange || step !== 'hold');

describeDepositSubsidy('e2e_deposit_subsidy/sweeps', ['deposit, first sweep', 'deposit, resweep'], {
  withSubsidyCases: true,
  rungs: {
    'deposit, first sweep': [CORNER_RUNG, ...RELAYER_RUNGS],
    'deposit, resweep': [CORNER_RUNG],
  },
});
