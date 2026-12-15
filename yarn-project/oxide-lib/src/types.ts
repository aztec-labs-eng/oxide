// The zero signature that clients and the relayer use. The rest of this module is in `oxide-lib-tee/src/types.ts`, which this module re-exports from its copy in `./tee/`.
// The enclave does not use this code, so a change here does not change the enclave PCR0.
import { Fr } from '@aztec-labs/aztec.js/fields';

import type { K1NoteSignature } from './tee/types.js';

export * from './tee/types.js';

/** A zero signature, for a place that needs a signature that nothing verifies. */
export const ZERO_K1_NOTE_SIGNATURE: K1NoteSignature = { sLo: Fr.ZERO, sHi: Fr.ZERO, rLo: Fr.ZERO, rHi: Fr.ZERO };
