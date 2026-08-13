// Gas to call Rollup.submitEpochRootProof with a real proof.
// Measured in aztec-packages/end-to-end/src/e2e_prover/full.test.ts with a real proof.
// const ROLLUP__SUBMIT_EPOCH_ROOT_PROOF_GAS = 575_113n;
// Overhead the FirstProverProofSubmitter adds around the proof for first-prover capture.
// Measured in l1-contracts test/periphery/FirstProverProofSubmitter.gas.t.sol.
// const FIRST_PROVER_PROOF_SUBMITTER__CAPTURE_OVERHEAD_GAS = 57_558n;

// Gas to submit through the FirstProverProofSubmitter:
// ROLLUP__SUBMIT_EPOCH_ROOT_PROOF_GAS + FIRST_PROVER_PROOF_SUBMITTER__CAPTURE_OVERHEAD_GAS
export const ROLLUP__SUBMIT_EPOCH_PROOF_GAS = 640_000n; // 632_671n

export const EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT = 0n;
export const EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT_MARGIN_BPS = 0n;

// Off-chain proving cost per checkpoint, in the price oracle's common quote currency.
export const EARLY_SUBMIT_POLICY__PROVING_COST_PER_CHECKPOINT = 0n;

// The forward-looking early-submit check evaluates an unproven epoch, so it can't simulate the (not-yet-
// submittable) `processProverClaims` batch. It approximates the batch's EXECUTION gas — what the Pool would
// measure with `gasleft()` — with a base + per-claim estimate. The intrinsic gas, the calldata, and the
// settlement tail are not in these numbers: the subsidy manager adds those itself from its own constants.
//   base      ≈ the Pool's batch framing and the manager's quote.
//   per-claim ≈ the Outbox membership check and the portal's `proverWithdraw` work.
// Over-estimating only over-predicts profit off-chain; the on-chain payout is priced from the real
// measurement, so a wrong value here never reaches a payout.
export const EARLY_SUBMIT__CLAIM_BATCH_BASE_GAS = 60_000n;
export const EARLY_SUBMIT__CLAIM_PER_ITEM_GAS = 90_000n;

export const CLAIM_POLICY__MIN_CLAIM_PROFIT = 0n;
export const CLAIM_POLICY__MIN_CLAIM_PROFIT_MARGIN_BPS = 0n;
export const CLAIM_POLICY__MIN_BATCH_PROFIT = 0n;
export const CLAIM_POLICY__MIN_BATCH_PROFIT_MARGIN_BPS = 0n;
