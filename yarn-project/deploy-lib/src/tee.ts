import { OxidePortalContract } from '@oxide/l1-contracts';
import { FleetSigner } from '@oxide/oxide-client/fleet_signer.js';
import type { RegisteredTeeSigner } from '@oxide/oxide-client/types.js';

/**
 * Resolve the enclave HTTP endpoint from env. The env var is required — there is no in-process or
 * other fallback signer, so a missing value fails fast instead of silently producing misleading
 * signatures.
 */
export function enclaveUrlFromEnv(): string {
  const url = process.env.TEE_ENCLAVE_HTTP_URL;
  if (!url) {
    throw new Error('TEE_ENCLAVE_HTTP_URL is required (the version enclave-url, e.g. http://<host>:8080/rpc).');
  }
  return url;
}

/**
 * Connect to the enclave behind `TEE_ENCLAVE_HTTP_URL` and validate its boot attestation against
 * the portal's registered binding. Throws if the enclave isn't registered yet: the fleet's registrar
 * registers each enclave after it boots.
 */
export async function loadTeeSigner(portal: OxidePortalContract): Promise<RegisteredTeeSigner> {
  return await FleetSigner.connect(enclaveUrlFromEnv(), portal);
}
