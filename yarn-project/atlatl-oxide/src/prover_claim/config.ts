// Same as the withdrawal config (shared `Portal.release` + SubsidyManager stub).
export const PROVER_PORTAL_GAS_MODEL__RELEASE_FUNDS_GAS = 9_000n;
export const PROVER_PORTAL_GAS_MODEL__SUBSIDY_GAS = 0n;
export const PROVER_PORTAL_GAS_MODEL__SUBSIDE_RELEASE_FUNDS_GAS = 0n;

// Measured in l1-contracts/test/periphery/Pool.processWithdrawals.gas.t.sol (test_MeasureProverClaimGas).
export const PROVER_CLAIM__OPERATION_GAS = 68_000n;
