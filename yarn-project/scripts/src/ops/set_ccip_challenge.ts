import { createEthereumChain } from '@aztec/ethereum/chain';

import {
  readChallengeHashRounds,
  readResolverChallengeUrl,
  setChallengeHashRounds,
  updateResolverChallengeURL,
} from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { EnvState, ccipChallengeGatewayUrl } from '../lib/env_state.js';

/**
 * Configures the two-step CCIP challenge flow (test instrumentation) on an env's resolver record: points the
 * record's challenge URL at the resolver service's `/challenge` route, and optionally sets the registry's
 * global keccak-rounds knob. `--disable` clears the URL so resolution is single-step again.
 *
 *   ops:set-ccip-challenge --env dev --rounds 100000
 *   ops:set-ccip-challenge --env dev --disable
 */
export async function run(): Promise<void> {
  const env = parseEnvFlag(process.argv);
  if (!isAwsEnv(env)) {
    throw new Error(`set-ccip-challenge: requires an AWS env (dev/staging), got --env ${env}.`);
  }
  const disable = process.argv.includes('--disable');
  const roundsFlag = parseStringFlag(process.argv, 'rounds');

  const state = EnvState.forEnv(env);
  const registry = (await state.getAccountRegistry()) as Address | undefined;
  if (!registry) {
    throw new Error('no env AccountRegistry recorded — run the env-contracts step first.');
  }
  const [chainId, l1RpcUrl, recordOwnerKey, serviceBase] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.resolverRecordOwnerKey(),
    state.resolverServiceUrl(),
  ]);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const owner = privateKeyToAccount(recordOwnerKey as Hex);
  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });

  const url = disable ? '' : ccipChallengeGatewayUrl(serviceBase);
  console.error(`Setting resolver ${owner.address} challenge URL to '${url}'...`);
  await updateResolverChallengeURL(wallet, publicClient, registry, url);

  if (roundsFlag !== undefined) {
    console.error(`Setting challengeHashRounds to ${roundsFlag}...`);
    await setChallengeHashRounds(wallet, publicClient, registry, BigInt(roundsFlag));
  }

  const [currentUrl, currentRounds] = await Promise.all([
    readResolverChallengeUrl(publicClient, registry, owner.address),
    readChallengeHashRounds(publicClient, registry),
  ]);
  console.log(`CHALLENGE_URL=${currentUrl}`);
  console.log(`CHALLENGE_HASH_ROUNDS=${currentRounds}`);
}

runAsScript(import.meta.url, run);
