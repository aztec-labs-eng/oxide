/**
 * A failure that is deterministic for the same inputs: retrying with identical inputs yields the
 * same refusal. Callers should not retry these; they should surface them.
 */
export class PermanentError extends Error {}
