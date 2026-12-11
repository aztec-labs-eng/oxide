// The zero signature that clients and the relayer use. The rest of this module is in `@oxide/oxide-lib-tee/types.js`, which this module re-exports.
// The enclave does not use this code, so a change here does not change the enclave PCR0.
export * from '@oxide/oxide-lib-tee/types.js';

/** A zero signature, for a place that needs a signature that nothing verifies. */
export { ZERO_BLS_NOTE_SIGNATURE } from '@oxide/oxide-lib-tee/bls.js';
