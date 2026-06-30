export const CHECKPOINT_SOURCE__POLLING_INTERVAL_MS = 1_000;

export const PROVER_NODE_SYNC__POLL_INTERVAL_MS = 1_000;
// Timeout for waiting for the prover node's checkpointed tip to reach the batch's last checkpoint.
export const PROVER_NODE_SYNC__TIMEOUT_MS = 60_000;
// Wait this long after prover node syncs before starting partial proof.
export const PROVER_NODE_SYNC__SETTLE_DELAY_MS = 1_000;

// Poll interval for checking the prover node's partial proof job status until it reaches a terminal state.
export const PROOF_COMPLETION__POLL_INTERVAL_MS = 5_000;
// Timeout for waiting for the prover node's partial proof job to reach a terminal state.
export const PROOF_COMPLETION__TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
