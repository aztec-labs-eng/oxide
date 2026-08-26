import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../lib/entrypoint.js';

export async function run(): Promise<void> {
  const env = parseEnvFlag(process.argv);
  const version = parseStringFlag(process.argv, 'version');
  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v5).`);
  }

  const st = ProtocolVersionState.forEnv(env, version);
  const resolverState = ResolverState.forEnv(env);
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
    ['L1_PRIVATE_KEY', deployerKey],
    ['OXIDE_L1_KMS_KEY_ID', kmsKeyId],
    ['OXIDE_L1_KMS_ADDRESS', kmsAddress],
    ['TOKEN_ADDRESS', token],
    ['NITRO_VALIDATOR_ADDRESS', nitroValidator],
    ['PORTAL_ADDRESS', portal],
    ['L2_TOKEN_ADDRESS', l2Token],
    ['L2_SIPA_BROADCASTER_ADDRESS', l2SipaBroadcaster],
    ['ACCOUNT_REGISTRY_ADDRESS', resolverContracts?.accountRegistry],
    ['REGISTRATION_CONTROLLER_ADDRESS', resolverContracts?.registrationController],
    ['ACCOUNT_FACTORY_ADDRESS', resolverContracts?.accountFactory],
    ['FROZEN_NOTES_REFUND_VERIFIER_ADDRESS', verifiers?.frozenNotes],
    ['FROZEN_DEPOSIT_REFUND_VERIFIER_ADDRESS', verifiers?.frozenDeposit],
    ['UNPROCESSED_DEPOSIT_REFUND_VERIFIER_ADDRESS', verifiers?.unprocessedDeposit],
    ['TEE_ENCLAVE_HTTP_URL', enclaveUrl],
  ];
  const set = lines.filter((entry): entry is [string, string] => Boolean(entry[1]));

  const out = join(dirname(fileURLToPath(import.meta.url)), '../../.env');
  writeFileSync(out, set.map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  console.log(`wrote ${out} (${set.length} keys, env=${env} version=${version})`);
}

runAsScript(import.meta.url, run);
