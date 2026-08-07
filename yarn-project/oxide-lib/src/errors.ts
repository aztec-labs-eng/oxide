/**
 * A failure that is deterministic for the same inputs: retrying with identical inputs yields the
 * same refusal. Callers should not retry these; they should surface them.
 *
 * Lives in `oxide-lib` (rather than `oxide-client`) so both the enclave and the client can throw
 * it and use `err instanceof PermanentError` to classify uniformly.
 */
export class PermanentError extends Error {}
