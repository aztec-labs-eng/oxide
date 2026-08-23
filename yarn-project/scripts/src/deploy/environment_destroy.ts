import type { Env } from '@oxide/deploy-lib/state.js';

export function assertEnvironmentDestroyAllowed(env: Env): void {
  if (env !== 'dev') {
    throw new Error(
      `oxide env destroy is unsupported for non-ephemeral environment '${env}'. No resources were changed. ` +
        `Use \`oxide protocol teardown --env ${env} --version <v>\` when you only intend to rebuild one release.`,
    );
  }
}
