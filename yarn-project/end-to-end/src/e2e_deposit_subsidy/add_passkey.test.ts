import { FIVE_GWEI_RUNG, describeDepositSubsidy } from './suite.js';

// One rung. The sweeps suite runs the relayer's behavior at the quiet rung and at the rungs that move the base fee. At a
// lower base fee the same gas costs less, so the gas that the subsidy does not price costs the relayer less. The
// subsidy proof check does not cover a passkey addition, because the relayer can raise the gas limit of its user
// operation (OX-2325).
describeDepositSubsidy('e2e_deposit_subsidy/add_passkey', ['add passkey'], {
  withSubsidyCases: false,
  rungs: { 'add passkey': [FIVE_GWEI_RUNG] },
});
