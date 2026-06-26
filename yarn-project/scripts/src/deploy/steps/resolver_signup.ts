import { createEthereumChain } from '@aztec/ethereum/chain';

import { readResolver, resolverSignup } from '@oxide/l1-contracts';
import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { type Address, type Hex, createPublicClient, createWalletClient, hexToBytes, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { isAwsEnv, parseEnvFlag } from '../../lib/aws_env.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { EnvState, PLACEHOLDER_DEPOSIT_POOL, ccipGatewayUrl } from '../../lib/env_state.js';
import type { StepOpts } from '../cli_args.js';

/**
 * Creates the env's single resolver record, owned by the resolver-record-owner key. The record's
 * `depositPool` is a sentinel placeholder — `resolverSignup` only requires it non-zero and never
 * calls into it, and no resolution can dereference it before a user exists (none do before a
 * version). Every version deploy re-points the record to its real Pool via `updateResolverDepositPool`.
 *
 * `url` is the CCIP gateway template (env-stable), `depositFeeStore` is the env-shared store, and
 * `stealthPublicKey` is the resolver circuit key's public point. Idempotent: a no-op once a record
 * exists for the owner.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  if (!isAwsEnv(env)) {
    throw new Error(`resolver-signup: requires an AWS env (dev/staging), got --env ${env}.`);
  }
  const state = EnvState.forEnv(env);

  const [registry, depositFeeStore] = await Promise.all([state.getRegistry(), state.getDepositFeeStore()]);
  if (!registry || !depositFeeStore) {
    throw new Error('no env Registry / DepositFeeStore recorded — run the env-contracts step first.');
  }
  const [chainId, l1RpcUrl, recordOwnerKey, circuitKey, serviceBase] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.resolverRecordOwnerKey(),
    state.resolverCircuitKey(),
    state.resolverServiceUrl(),
  ]);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const owner = privateKeyToAccount(recordOwnerKey as Hex);

  const existing = await readResolver(publicClient, registry as Address, owner.address);
  if (existing.url && existing.url.length > 0) {
    console.log(`Resolver record for ${owner.address} already exists (url=${existing.url}).`);
    return;
  }

  // Public point of the resolver circuit key — what resolveWithProof binds the proof's resolver key to.
  const publicKey = Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(hexToBytes(circuitKey as Hex), false));
  const url = ccipGatewayUrl(serviceBase);

  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });
  console.error(`Signing up resolver ${owner.address}: url=${url} feeStore=${depositFeeStore} (placeholder pool)`);
  await resolverSignup(wallet, publicClient, registry as Address, {
    stealthPublicKey: publicKey.toCoordinates(),
    url,
    depositPool: PLACEHOLDER_DEPOSIT_POOL as Address,
    depositFeeStore: depositFeeStore as Address,
  });
  console.error('Resolver signup confirmed.');
}

runAsScript(import.meta.url, run);
