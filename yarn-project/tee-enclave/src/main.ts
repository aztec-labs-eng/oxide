// Enclave entry point: runs inside a Nitro enclave and attests via /dev/nsm. The public HTTP front end is the
// standalone proxy in `yarn-project/tee-proxy/`, which reaches this process over TCP loopback.
import { NsmAttestationProvider } from './attestation.js';
import { startEnclave } from './start.js';

startEnclave(new NsmAttestationProvider()).catch(err => {
  console.error('[oxide-tee enclave] fatal:', err);
  process.exit(1);
});
