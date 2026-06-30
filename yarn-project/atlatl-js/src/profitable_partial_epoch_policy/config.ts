export {
  PRICE_ORACLE__GAS_COST_TTL_MS,
  PRICE_ORACLE__NATIVE_TOKEN_PRICE_TTL_MS,
  PRICE_ORACLE__TOKEN_PRICE_TTL_MS,
} from '../price_oracle/config.js';

// Gas to call Rollup.submitEpochRootProof with a real proof.
// Measured in aztec-packages/end-to-end/src/e2e_prover/full.test.ts with a real proof.
// const ROLLUP__SUBMIT_EPOCH_ROOT_PROOF_GAS = 575_113n;
// Overhead the FirstProverProofSubmitter adds around the proof for first-prover capture.
// Measured in l1-contracts test/periphery/FirstProverProofSubmitter.gas.t.sol.
// const FIRST_PROVER_PROOF_SUBMITTER__CAPTURE_OVERHEAD_GAS = 57_558n;

// Gas to submit through the FirstProverProofSubmitter:
// ROLLUP__SUBMIT_EPOCH_ROOT_PROOF_GAS + FIRST_PROVER_PROOF_SUBMITTER__CAPTURE_OVERHEAD_GAS
export const ROLLUP__SUBMIT_EPOCH_PROOF_GAS = 640_000n; // 632_671n

// Pool-side gas for the prover-claim batch, measured in
// l1-contracts/test/periphery/Pool.gas.t.sol (test_MeasureProverClaimGas).
export const POOL_GAS_MODEL__BASE_BATCH_GAS = 103_000n; // Measured: 102_311
export const POOL_GAS_MODEL__PER_CLAIM_GAS = 24_500n; // Measured: 23_911

export const EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT = 0n;
export const EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT_MARGIN_BPS = 0n;

export const CLAIM_POLICY__MIN_PROVER_REWARD = 0n;
export const CLAIM_POLICY__MIN_CLAIM_PROFIT = 0n;
export const CLAIM_POLICY__MIN_CLAIM_PROFIT_MARGIN_BPS = 0n;
export const CLAIM_POLICY__MIN_BATCH_PROFIT = 0n;
export const CLAIM_POLICY__MIN_BATCH_PROFIT_MARGIN_BPS = 0n;
