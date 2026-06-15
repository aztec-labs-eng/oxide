// Print the per-version SSM parameter names that a `--complete` teardown clears, fully resolved from
// the deploy code's own authority (state.ts): the version-path layout (VersionState.versionParam) and
// the key groups (HOST_OUTPUT_KEYS + L2_OPERATOR_KEYS + L1_L2_OUTPUT_KEYS). The migration's stale-SSM
// reset deletes exactly these, so sourcing both the prefix and the key set from here keeps the reset
// in lockstep with teardown — a path or key added in state.ts can't be torn down but left stale.
//
//   node migration/version_ssm.mjs <repo-root> <env> <version>
//
// Emits the full parameter names space-separated on one line, resolved from the given tree's built
// `dest/lib/state.js` — the same typed SSM surface the deploy and teardown steps write through.

import { join } from 'node:path';

const [repoRoot, env, version] = process.argv.slice(2);
if (!repoRoot || !env || !version) {
  throw new Error('Usage: node migration/version_ssm.mjs <repo-root> <env> <version>');
}

const { VersionState, HOST_OUTPUT_KEYS, L2_OPERATOR_KEYS, L1_L2_OUTPUT_KEYS } = await import(
  join(repoRoot, 'yarn-project/scripts/dest/lib/state.js')
);

const state = VersionState.forEnv(env, version);
const keys = [...HOST_OUTPUT_KEYS, ...L2_OPERATOR_KEYS, ...L1_L2_OUTPUT_KEYS];
const names = keys.map((k) => state.versionParam(k));
process.stdout.write(names.join(' ') + '\n');
