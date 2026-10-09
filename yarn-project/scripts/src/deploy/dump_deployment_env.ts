import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../lib/entrypoint.js';
import { byLabel, readPublishedManifest } from '../lib/live_deployment.js';

/**
 * Regenerate the gitignored `yarn-project/scripts/.env` that the `ops:*` runners read, from the
 * version's runtime values in SSM (`VersionState`) and the version's published manifest entry, which carries the
 * contract addresses and the enclave URL. The ops runners read pure dotenv, not SSM, so this is what points them at a deployed
 * version without hand-editing a file. AWS creds resolve via the standard chain (`AWS_PROFILE`), identically to
 * `deploy/deploy`.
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
  const entry = byLabel((await readPublishedManifest(deploymentEnv)).doc, version);
  const [l1RpcUrl, chainId, nodeUrl, nodeApiKey, rollupVersion, deployerKey, token, nitroValidator, teeRegistry] =
    await Promise.all([
      st.l1RpcUrl(),
      st.chainId(),
      st.aztecNodeUrl(),
      st.aztecNodeApiKey(),
      st.rollupVersionPin(),
      st.deployerKey(),
      st.token(),
      st.optionalL1('nitro-validator'),
      st.getTeeRegistry(),
    ]);

  const lines: [string, string | undefined][] = [
    ['ETHEREUM_HOST', l1RpcUrl],
    ['L1_CHAIN_ID', chainId],
    ['AZTEC_NODE_URL', nodeUrl],
    ['AZTEC_NODE_API_KEY', nodeApiKey],
    ['ROLLUP_VERSION', rollupVersion],
    ['L1_PRIVATE_KEY', deployerKey],
    ['TOKEN_ADDRESS', token],
    ['NITRO_VALIDATOR_ADDRESS', nitroValidator],
    ['TEE_REGISTRY_ADDRESS', teeRegistry],
    ['PORTAL_ADDRESS', entry.portal],
    ['FPC_FUNDER_ADDRESS', entry.fpcFunder],
    ['L2_TOKEN_ADDRESS', entry.l2Token],
    ['L2_BROADCASTER_ADDRESS', entry.l2Broadcaster],
    ['NAME_REGISTRY_ADDRESS', entry.nameRegistry],
    ['SIPA_FACTORY_ADDRESS', entry.sipaFactory],
    ['FORWARDING_TABLE_ADDRESS', entry.forwardingTable],
    ['ACCOUNT_FACTORY_ADDRESS', entry.accountFactory],
    ['FROZEN_NOTES_REFUND_VERIFIER_ADDRESS', entry.frozenNotesRefundVerifier],
    ['FROZEN_DEPOSIT_REFUND_VERIFIER_ADDRESS', entry.frozenDepositRefundVerifier],
    ['UNPROCESSED_DEPOSIT_REFUND_VERIFIER_ADDRESS', entry.unprocessedDepositRefundVerifier],
    ['TEE_ENCLAVE_HTTP_URL', entry.enclaveUrl],
  ];
  const set = lines.filter((entry): entry is [string, string] => Boolean(entry[1]));

  // Anchored on this file rather than cwd so it lands in the same place from any directory.
  const out = join(dirname(fileURLToPath(import.meta.url)), '../../.env');
  writeFileSync(out, set.map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  console.log(`wrote ${out} (${set.length} keys, deploymentEnv=${deploymentEnv} version=${version})`);
}

runAsScript(import.meta.url, run);
