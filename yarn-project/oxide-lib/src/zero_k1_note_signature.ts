import { Fr } from '@aztec-labs/aztec.js/fields';

import type { K1NoteSignature } from '@oxide/enclave-lib/types.js';

/** A zero signature, for a place that needs a signature that nothing verifies. */
export const ZERO_K1_NOTE_SIGNATURE: K1NoteSignature = { sLo: Fr.ZERO, sHi: Fr.ZERO, rLo: Fr.ZERO, rHi: Fr.ZERO };
