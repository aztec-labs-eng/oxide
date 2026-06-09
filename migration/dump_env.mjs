// Regenerate the gitignored `yarn-project/scripts/.env` that the `ops:*` runners read, from the
// `/oxide/<env>/versions/<version>/*` and `/oxide/<env>/l1/*` SSM handles a deploy wrote. The ops
// runners read pure dotenv (not SSM), so the orchestrator rebuilds `.env` after each deploy and
// before each usage phase so a from-clean run never depends on a hand-edited file.
//
// Reuses the deploy code's own `VersionState` (the same typed SSM surface the deploy steps write
// through) so the env mirrors exactly what was deployed. Resolve AWS creds via the standard chain
// (`AWS_PROFILE=oxide`), identical to `deploy/deploy`.
//
//   node migration/dump_env.mjs <env> <version> <repo-root>
//
// Writes <repo-root>/yarn-project/scripts/.env.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [env, version, repoRoot] = process.argv.slice(2);
if (!env || !version || !repoRoot) {
  throw new Error('Usage: node migration/dump_env.mjs <env> <version> <repo-root>');
}

const { VersionState } = await import(join(repoRoot, 'yarn-project/scripts/dest/lib/state.js'));
const st = VersionState.forEnv(env, version);

const [
  l1RpcUrl,
  chainId,
  nodeUrl,
  rollupVersion,
  sponsoredFpc,
  deployerKey,
  token,
  nitroValidator,
  portal,
  l2Token,
  enclaveUrl,
  verifiers,
] = await Promise.all([
  st.l1RpcUrl(),
  st.chainId(),
  st.aztecNodeUrl(),
  st.rollupVersionPin(),
  st.sponsoredFpc(),
  st.deployerKey(),
  st.optionalL1('test-token-address'),
  st.optionalL1('nitro-validator'),
  st.getPortal(),
  st.getL2Token(),
  st.getEnclaveUrl(),
  st.getVerifiers(),
]);

const lines = [
  ['ETHEREUM_HOST', l1RpcUrl],
  ['L1_CHAIN_ID', chainId],
  ['AZTEC_NODE_URL', nodeUrl],
  ['ROLLUP_VERSION', rollupVersion],
  ['SPONSORED_FPC_ADDRESS', sponsoredFpc],
  ['L1_PRIVATE_KEY', deployerKey],
  ['TOKEN_ADDRESS', token],
  ['NITRO_VALIDATOR_ADDRESS', nitroValidator],
  ['PORTAL_ADDRESS', portal],
  ['L2_TOKEN_ADDRESS', l2Token],
  ['FROZEN_NOTES_REFUND_VERIFIER_ADDRESS', verifiers?.frozenNotes],
  ['FROZEN_DEPOSIT_REFUND_VERIFIER_ADDRESS', verifiers?.frozenDeposit],
  ['UNPROCESSED_DEPOSIT_REFUND_VERIFIER_ADDRESS', verifiers?.unprocessedDeposit],
  ['TEE_ENCLAVE_HTTP_URL', enclaveUrl],
].filter(([, v]) => v !== undefined && v !== null && v !== '');

const out = join(repoRoot, 'yarn-project/scripts/.env');
writeFileSync(out, lines.map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
console.log(`wrote ${out} (${lines.length} keys, env=${env} version=${version})`);
