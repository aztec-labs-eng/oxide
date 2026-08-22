import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../lib/entrypoint.js';

/**
 * Regenerate the gitignored `yarn-project/scripts/.env` that the `ops:*` runners read, from the
 * `/oxide/<env>/versions/<version>/*`, `/oxide/<env>/l1/*` and
 * `/oxide/<env>/shared/*` handles a deploy wrote. The ops runners read pure dotenv, not SSM, so
 * this is what points them at a deployed version without hand-editing a file.
 *
 * Reads through the deploy's own `VersionState` / `ResolverState` — the same typed SSM surface the deploy
 * steps write — so the file mirrors exactly what was deployed. AWS creds resolve via the standard
 * chain (`AWS_PROFILE`), identically to `oxide version deploy`.
 *
 * `RESOLVER_L2_ADDRESS` is deliberately not written: the ops scripts that want it fall back to the
 * AccountRegistry record (`sync_deposits.ts`, the swept-deposit refunds), which is correct for the
 * version the resolver has most recently cut over to.
 *
 *   deploy:dump-env --env dev --version v5
 */
export async function run(): Promise<void> {
  const env = parseEnvFlag(process.argv);
  const version = parseStringFlag(process.argv, 'version');
  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v5).`);
  }

  const st = VersionState.forEnv(env, version);
  const resolverState = ResolverState.forEnv(env);
  // The handles decide what the key line is. Read first so the raw secret is never fetched — and so
  // it never lands in a file on disk — once the deployer signs through KMS.
  const [kmsKeyId, kmsAddress] = await Promise.all([st.signingKeyArn('deployer'), st.signingKeyAddress('deployer')]);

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
    resolverContracts,
  ] = await Promise.all([
    st.l1RpcUrl(),
    st.chainId(),
    st.aztecNodeUrl(),
    st.rollupVersionPin(),
    kmsKeyId ? Promise.resolve(undefined) : st.deployerKey(),
    st.token(),
    st.optionalL1('nitro-validator'),
    st.getPortal(),
    st.getL2Token(),
    ResolverState.forEnv(env).getSipaBroadcaster(),
    st.getEnclaveUrl(),
    st.getVerifiers(),
    resolverState.getContracts(),
  ]);

  const lines: [string, string | undefined][] = [
    ['ETHEREUM_HOST', l1RpcUrl],
    ['L1_CHAIN_ID', chainId],
    ['AZTEC_NODE_URL', nodeUrl],
    ['ROLLUP_VERSION', rollupVersion],
    // `l1Account()` prefers the KMS handles over L1_PRIVATE_KEY, exactly as the hydrated deploy path does.
    ['L1_PRIVATE_KEY', deployerKey],
    ['OXIDE_L1_KMS_KEY_ID', kmsKeyId],
    ['OXIDE_L1_KMS_ADDRESS', kmsAddress],
    ['TOKEN_ADDRESS', token],
    ['NITRO_VALIDATOR_ADDRESS', nitroValidator],
    ['PORTAL_ADDRESS', portal],
    ['L2_TOKEN_ADDRESS', l2Token],
    ['L2_SIPA_BROADCASTER_ADDRESS', l2SipaBroadcaster],
    ['ACCOUNT_REGISTRY_ADDRESS', resolverContracts?.accountRegistry],
    ['ACCOUNT_FACTORY_ADDRESS', resolverContracts?.accountFactory],
    ['FROZEN_NOTES_REFUND_VERIFIER_ADDRESS', verifiers?.frozenNotes],
    ['FROZEN_DEPOSIT_REFUND_VERIFIER_ADDRESS', verifiers?.frozenDeposit],
    ['UNPROCESSED_DEPOSIT_REFUND_VERIFIER_ADDRESS', verifiers?.unprocessedDeposit],
    ['TEE_ENCLAVE_HTTP_URL', enclaveUrl],
  ];
  const set = lines.filter((entry): entry is [string, string] => Boolean(entry[1]));

  // Anchored on this file rather than cwd so it lands in the same place from any directory.
  const out = join(dirname(fileURLToPath(import.meta.url)), '../../.env');
  writeFileSync(out, set.map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  console.log(`wrote ${out} (${set.length} keys, env=${env} version=${version})`);
}

runAsScript(import.meta.url, run);
