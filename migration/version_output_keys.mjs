// Print the per-version SSM deploy-output key suffixes that a `--complete` teardown clears, sourced
// from the deploy code's own key-group constants (state.ts) so the migration's stale-SSM reset stays
// in lockstep with teardown. If an output key is added to one of those groups, both `teardown
// --complete` and `reset_stale_version_ssm` pick it up; hardcoding the list here would let teardown
// clear a key the reset leaves stale — reviving the codeless-address bug the reset guards against.
//
//   node migration/version_output_keys.mjs <repo-root>
//
// Emits the keys space-separated on one line (the union of HOST_OUTPUT_KEYS, L2_OPERATOR_KEYS,
// L1_L2_OUTPUT_KEYS), resolved from the given tree's built `dest/lib/state.js` — the same typed SSM
// surface the deploy and teardown steps write through.

import { join } from 'node:path';

const [repoRoot] = process.argv.slice(2);
if (!repoRoot) {
  throw new Error('Usage: node migration/version_output_keys.mjs <repo-root>');
}

const { HOST_OUTPUT_KEYS, L2_OPERATOR_KEYS, L1_L2_OUTPUT_KEYS } = await import(
  join(repoRoot, 'yarn-project/scripts/dest/lib/state.js')
);

const keys = [...HOST_OUTPUT_KEYS, ...L2_OPERATOR_KEYS, ...L1_L2_OUTPUT_KEYS];
process.stdout.write(keys.join(' ') + '\n');
