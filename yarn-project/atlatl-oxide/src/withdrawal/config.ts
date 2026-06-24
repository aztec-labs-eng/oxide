// Portal-side gas costs for the Oxide TEEPortal, measured in
// l1-contracts/test/periphery/Pool.processWithdrawals.gas.t.sol (test_MeasurePortalGas).

// `withdraw` operation gas is split so the path-dependent part is computed per job:
//   operationGas = calldataGas(processData) + EXEC_BASE + EXEC_PER_PATH_ELEMENT * pathLength
export const PORTAL_GAS_MODEL__OPERATION__WITHDRAW_EXEC_BASE = 93_000n; // Measured: 92,710
export const PORTAL_GAS_MODEL__OPERATION__WITHDRAW_EXEC_PER_PATH_ELEMENT = 1_300n; // Measured: 1,227

export const PORTAL_GAS_MODEL__RELEASE_FUNDS_GAS = 9_000n; // Measured: 6,618

// TODO: Update these values once SubsidyManager is implemented.
export const PORTAL_GAS_MODEL__SUBSIDY_GAS = 0n;
export const PORTAL_GAS_MODEL__SUBSIDE_RELEASE_FUNDS_GAS = 0n;
