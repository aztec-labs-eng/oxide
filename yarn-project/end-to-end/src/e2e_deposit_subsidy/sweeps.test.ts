import { CORNER_RUNG, DEPOSIT_LADDER, GAS_ROW_CHECKS, describeDepositSubsidy } from './suite.js';

/**
 * The rungs that check what the relayer does, not where the subsidy is live: the quiet rung, and the rungs that move the
 * base fee between the relayer's quote and its transaction.
 */
const RELAYER_RUNGS = DEPOSIT_LADDER.filter(({ belowSubsidyRange, step }) => belowSubsidyRange || step !== 'hold');

describeDepositSubsidy('e2e_deposit_subsidy/sweeps', ['deposit, first sweep', 'deposit, resweep', 'registration'], {
  withSubsidyCases: true,
  rungs: {
    'deposit, first sweep': [CORNER_RUNG, ...RELAYER_RUNGS],
    'deposit, resweep': [CORNER_RUNG],
    registration: [GAS_ROW_CHECKS.registration!.rung],
  },
});
