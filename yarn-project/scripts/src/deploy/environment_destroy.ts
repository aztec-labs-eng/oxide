import type { Env } from '@oxide/deploy-lib/state.js';

/**
 * Refuse before an environment-level destroy starts removing version or resolver resources. This mirrors
 * today's bootstrap tfvars: only dev is ephemeral. Bootstrap independently enforces its own gate, and the
 * signing-key roots are excluded from bulk destroy even for dev.
 */
export function assertEnvironmentDestroyAllowed(env: Env): void {
  if (env !== 'dev') {
    throw new Error(
      `oxide env destroy is unsupported for non-ephemeral environment '${env}'. No resources were changed. ` +
        `Use \`oxide version teardown --env ${env} --version <v>\` when you only intend to rebuild one release.`,
    );
  }
}
