// Regenerate the gitignored `yarn-project/scripts/.env` that the `ops:*` runners read, from the
// `/oxide/<env>/versions/<version>/*`, `/oxide/<env>/l1/*`, and `/oxide/<env>/shared/*` SSM handles a
// deploy wrote. The ops runners read pure dotenv (not SSM), so the orchestrator rebuilds `.env` before
// each step so a resumed run never depends on a hand-edited file.
//
// Reuses the deploy code's own `VersionState` / `EnvState` (the same typed SSM surface the deploy steps
// write through) so the env mirrors exactly what was deployed. AWS creds resolve via the standard chain
// (`AWS_PROFILE`), identical to `deploy/deploy`.
//
//   node migration/dump_env.mjs <env> <version> <repo-root>
//
// Writes <repo-root>/yarn-project/scripts/.env.

import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [env, version, repoRoot] = process.argv.slice(2);
if (!env || !version || !repoRoot) {
  throw new Error(
    "Usage: node migration/dump_env.mjs <env> <version> <repo-root>",
  );
}

const dest = (pkg, p) =>
  pathToFileURL(resolve(repoRoot, `yarn-project/${pkg}/dest`, p)).href;
const { VersionState } = await import(dest("deploy-lib", "state.js"));
const { EnvState } = await import(dest("deploy-lib", "env_state.js"));

// The version-correct resolver L2 address (the sender that tagged this tree's SIPA notes). The AccountRegistry
// record's l2Address is rewritten by every resolver cutover, so scripts must not follow it for discovery.
// Trees without the helper fall back to the live record.
let resolverL2;
try {
  const { deriveResolverL2Address } = await import(
    dest("scripts", "lib/resolver_l2_address.js")
  );
  resolverL2 = await deriveResolverL2Address(env);
} catch (err) {
  console.warn(
    `RESOLVER_L2_ADDRESS not derived (${err.message.split("\n")[0]}); scripts fall back to the AccountRegistry record.`,
  );
}
const st = VersionState.forEnv(env, version);
const envState = EnvState.forEnv(env);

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
  l2SipaBroadcaster,
  enclaveUrl,
  verifiers,
  envContracts,
  exitSubsidyManager,
] = await Promise.all([
  st.l1RpcUrl(),
  st.chainId(),
  st.aztecNodeUrl(),
  st.rollupVersionPin(),
  st.sponsoredFpc(),
  st.deployerKey(),
  st.token(),
  st.optionalL1("nitro-validator"),
  st.getPortal(),
  st.getL2Token(),
  st.getL2SipaBroadcaster(),
  st.getEnclaveUrl(),
  st.getVerifiers(),
  envState.getContracts(),
  st.getExitSubsidyManager(),
]);

const lines = [
  ["ETHEREUM_HOST", l1RpcUrl],
  ["L1_CHAIN_ID", chainId],
  ["AZTEC_NODE_URL", nodeUrl],
  ["ROLLUP_VERSION", rollupVersion],
  ["SPONSORED_FPC_ADDRESS", sponsoredFpc],
  ["L1_PRIVATE_KEY", deployerKey],
  ["TOKEN_ADDRESS", token],
  ["NITRO_VALIDATOR_ADDRESS", nitroValidator],
  ["PORTAL_ADDRESS", portal],
  ["L2_TOKEN_ADDRESS", l2Token],
  ["L2_SIPA_BROADCASTER_ADDRESS", l2SipaBroadcaster],
  ["RESOLVER_L2_ADDRESS", resolverL2],
  ["ACCOUNT_REGISTRY_ADDRESS", envContracts?.accountRegistry],
  ["ACCOUNT_FACTORY_ADDRESS", envContracts?.accountFactory],
  ["FROZEN_NOTES_REFUND_VERIFIER_ADDRESS", verifiers?.frozenNotes],
  ["FROZEN_DEPOSIT_REFUND_VERIFIER_ADDRESS", verifiers?.frozenDeposit],
  [
    "UNPROCESSED_DEPOSIT_REFUND_VERIFIER_ADDRESS",
    verifiers?.unprocessedDeposit,
  ],
  ["TEE_ENCLAVE_HTTP_URL", enclaveUrl],
  ["EXIT_SUBSIDY_MANAGER_ADDRESS", exitSubsidyManager],
].filter(([, v]) => v !== undefined && v !== null && v !== "");

const out = join(repoRoot, "yarn-project/scripts/.env");
writeFileSync(out, lines.map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
console.log(
  `wrote ${out} (${lines.length} keys, env=${env} version=${version})`,
);
