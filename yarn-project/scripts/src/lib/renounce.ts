import type { DeployEnv } from './aws_env.js';

/**
 * Whether `register_enclave` should renounce portal ownership after the enclave is registered.
 *
 * DESIGN.md models the portal owner as bootstrap-only: it approves a set of PCR0s during
 * deployment and then renounces, finalizing the acceptable-image set (and giving up the owner's
 * emergency force-freeze power). cd-dev deploys a fresh, disposable portal per `dev-*` tag, so it
 * renounces on every release — exercising the finalized-owner trust model end-to-end.
 *
 * `local` deliberately does NOT renounce: local-dev iterates against a persistent portal, and
 * renouncing would permanently brick `setApprovedTeePcr0` on it (no way to approve the next
 * locally-built image). This mirrors the `--env`-gated `setApprovedTeePcr0` boundary in
 * `register_enclave`.
 *
 * The `DeployEnv` union is `'local' | 'dev'`; the `switch` is exhaustive so adding a future env
 * (e.g. `staging`/`prod`) forces a deliberate decision here rather than silently inheriting either
 * branch.
 */
export function shouldRenounceOwnershipAfterRegistration(env: DeployEnv): boolean {
  switch (env) {
    case 'dev':
      return true;
    case 'local':
      return false;
  }
}
