import { environmentFor } from '@oxide/deploy-lib/environment_config.js';
import type { Env } from '@oxide/deploy-lib/state.js';

import type { DestroyStep } from './env_graph.js';

export function assertEnvironmentDestroyAllowed(env: Env): void {
  if (!environmentFor(env).lifecycle.allow_automated_destroy) {
    throw new Error(
      `oxide env destroy is unsupported for non-ephemeral environment '${env}'. No resources were changed. ` +
        `Use \`oxide protocol teardown --env ${env} --version <v>\` when you only intend to rebuild one release.`,
    );
  }
}

/** Environment destroy can retire at most one version itself. Include the active version explicitly,
 * and tear down every other staged version before removing the shared layers underneath them. */
export function assertEnvironmentVersionsCovered(
  env: Env,
  staged: readonly string[],
  liveVersion: string | undefined,
  pendingVersion: string | undefined,
  requestedVersion: string | undefined,
): void {
  const uncovered = [
    ...new Set([...staged, ...(liveVersion ? [liveVersion] : []), ...(pendingVersion ? [pendingVersion] : [])]),
  ].filter(version => version !== requestedVersion);
  if (uncovered.length === 0) {
    return;
  }
  throw new Error(
    `'${env}' still has active or staged version${uncovered.length === 1 ? '' : 's'} not covered by this destroy: ` +
      `${uncovered.join(', ')}. Destroying the shared trees would orphan ` +
      `their runtime or control-plane pointer. Run \`oxide protocol teardown --env ${env} --version <v> ` +
      `--complete\` for inactive versions first, then pass \`--version ${liveVersion ?? uncovered[0]}\` to ` +
      '`oxide env destroy` for the last active version.',
  );
}

export interface DestroySelection {
  steps: DestroyStep[];
  done: DestroyStep[];
  skipped: DestroyStep[];
}

/**
 * Split the destroy sequence at `--from`. A late failure leaves every earlier root empty, and rerunning those roots
 * only hides the failure behind a long replay, so a resume starts at the step that failed.
 */
export function selectDestroySteps(
  sequence: readonly DestroyStep[],
  opts: { version?: string; from?: string },
): DestroySelection {
  const applicable = sequence.filter(step => !step.perVersion || opts.version);
  const skipped = sequence.filter(step => step.perVersion && !opts.version);
  if (!opts.from) {
    return { steps: [...applicable], done: [], skipped };
  }
  const start = applicable.findIndex(step => step.id === opts.from);
  if (start === -1) {
    throw new Error(
      `--from ${opts.from}: no such destroy step. This run's steps are ${applicable.map(s => s.id).join(', ')}. ` +
        'Nothing was destroyed.',
    );
  }
  return { steps: applicable.slice(start), done: applicable.slice(0, start), skipped };
}
