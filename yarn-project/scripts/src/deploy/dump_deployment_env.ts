import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvContractsOutdatedError, DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../lib/entrypoint.js';

/**
 * Regenerate the gitignored `yarn-project/scripts/.env` that the `ops:*` runners read, from the
 * `/oxide/<deployment-env>/versions/<version>/*`, `/oxide/<deployment-env>/l1/*` and
 * `/oxide/<deployment-env>/shared/*` handles a deploy wrote. The ops runners read pure dotenv, not SSM, so
 * this is what points them at a deployed version without hand-editing a file.
 *
 * Reads through the deploy's own `VersionState` / `DeploymentEnvState` — the same typed SSM surface the deploy
 * steps write — so the file mirrors exactly what was deployed. AWS creds resolve via the standard
 * chain (`AWS_PROFILE`), identically to `deploy/deploy`.
 *
 * `RESOLVER_L2_ADDRESS` is deliberately not written: the ops scripts that want it fall back to the
 * AccountMetadataRegistry record (`sync_deposits.ts`, the swept-deposit refunds), which is correct for the
 * version the resolver has most recently cut over to.
 *
 *   deploy:dump-deployment-env --deployment-env dev --version v5
 */
export async function run(): Promise<void> {
  const deploymentEnv = parseDeploymentEnvFlag(process.argv);
  const version = parseStringFlag(process.argv, 'version');
  if (!version) {
    throw new Error(
      `--deployment-env ${deploymentEnv} requires --version <v> (per-version SSM scope, e.g. --version v5).`,
    );
  }

  const st = VersionState.forDeploymentEnv(deploymentEnv, version);
  const deploymentEnvState = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const [
    l1RpcUrl,
    chainId,
    nodeUrl,
    rollupVersion,
    deployerKey,
    token,
    nitroValidator,
    portal,
    l2Token,
    l2SipaBroadcaster,
    enclaveUrl,
    verifiers,
    deploymentEnvContracts,
  ] = await Promise.all([
    st.l1RpcUrl(),
    st.chainId(),
    st.aztecNodeUrl(),
    st.rollupVersionPin(),
    st.deployerKey(),
    st.token(),
    st.optionalL1('nitro-validator'),
    st.getPortal(),
    st.getL2Token(),
    st.getL2SipaBroadcaster(),
    st.getEnclaveUrl(),
    st.getVerifiers(),
    readContractsForDump(deploymentEnvState),
  ]);

  const lines: [string, string | undefined][] = [
    ['ETHEREUM_HOST', l1RpcUrl],
    ['L1_CHAIN_ID', chainId],
    ['AZTEC_NODE_URL', nodeUrl],
    ['ROLLUP_VERSION', rollupVersion],
    ['L1_PRIVATE_KEY', deployerKey],
    ['TOKEN_ADDRESS', token],
    ['NITRO_VALIDATOR_ADDRESS', nitroValidator],
    ['PORTAL_ADDRESS', portal],
    ['L2_TOKEN_ADDRESS', l2Token],
    ['L2_SIPA_BROADCASTER_ADDRESS', l2SipaBroadcaster],
    ['NAME_REGISTRY_ADDRESS', deploymentEnvContracts?.nameRegistry],
    ['SIPA_FACTORY_ADDRESS', deploymentEnvContracts?.sipaFactory],
    ['ACCOUNT_FACTORY_ADDRESS', deploymentEnvContracts?.accountFactory],
    ['FROZEN_NOTES_REFUND_VERIFIER_ADDRESS', verifiers?.frozenNotes],
    ['FROZEN_DEPOSIT_REFUND_VERIFIER_ADDRESS', verifiers?.frozenDeposit],
    ['UNPROCESSED_DEPOSIT_REFUND_VERIFIER_ADDRESS', verifiers?.unprocessedDeposit],
    ['TEE_ENCLAVE_HTTP_URL', enclaveUrl],
  ];
  const set = lines.filter((entry): entry is [string, string] => Boolean(entry[1]));

  // Anchored on this file rather than cwd so it lands in the same place from any directory.
  const out = join(dirname(fileURLToPath(import.meta.url)), '../../.env');
  writeFileSync(out, set.map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  console.log(`wrote ${out} (${set.length} keys, deploymentEnv=${deploymentEnv} version=${version})`);
}

async function readContractsForDump(state: DeploymentEnvState) {
  try {
    return await state.getContracts();
  } catch (err) {
    if (err instanceof DeploymentEnvContractsOutdatedError) {
      console.error(`${err.message} The partial set is left out of .env.`);
      return undefined;
    }
    throw err;
  }
}

runAsScript(import.meta.url, run);
