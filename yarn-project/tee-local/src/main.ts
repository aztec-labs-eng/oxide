// Local-dev enclave entry point. Wires `LocalAttestationProvider` (synthetic CA chain, no
// /dev/nsm) into the shared `startEnclave` runtime from `@oxide/tee-enclave`. Used by
// `yarn workspace @oxide/tee-local start:local:enclave` on a dev box; never runs inside a real
// Nitro enclave and never ships in the production EIF.
import { startEnclave } from '@oxide/tee-enclave/start.js';

import { LocalAttestationProvider } from './attestation_local.js';

console.warn(
  '[oxide-tee enclave] WARNING: using LOCAL attestation provider (synthetic CA chain) — ' +
    'never deploy this to production',
);

startEnclave(new LocalAttestationProvider()).catch(err => {
  console.error('[oxide-tee enclave] fatal:', err);
  process.exit(1);
});
