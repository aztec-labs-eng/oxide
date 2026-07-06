import { OxidePortalContract } from '@oxide/l1-contracts';
import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';
import type { TeeSigner } from '@oxide/oxide-lib/types.js';

/**
 * Resolve the enclave HTTP endpoint from env. Local dev runs the enclave + proxy on the dev
 * box; prod points at the EC2 proxy. The env var is required — there is no in-process or
 * other fallback signer, so a missing value fails fast instead of silently producing
 * misleading signatures.
 */
export function enclaveUrlFromEnv(): string {
  const url = process.env.TEE_ENCLAVE_HTTP_URL;
  if (!url) {
    throw new Error(
      'TEE_ENCLAVE_HTTP_URL is required (e.g. http://127.0.0.1:8080/rpc for local dev, ' +
        'http://<ec2-eip>:8080/rpc for production).',
    );
  }
  return url;
}

/**
 * Connect to the enclave behind `TEE_ENCLAVE_HTTP_URL` and validate its boot attestation against
 * the portal's registered binding. Throws if the enclave isn't registered yet — run
 * `deploy:register-enclave` first.
 */
export async function loadTeeSigner(portal: OxidePortalContract): Promise<TeeSigner> {
  return await RemoteTeeSigner.connect(enclaveUrlFromEnv(), portal);
}
