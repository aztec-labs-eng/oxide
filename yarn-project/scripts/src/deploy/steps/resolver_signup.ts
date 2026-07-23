import { createEthereumChain } from '@aztec/ethereum/chain';

import {
  readDomainOwner,
  readResolver,
  readResolverChallengeUrl,
  resolverSignup,
  transferDomainOwnership,
  updateResolverChallengeURL,
} from '@oxide/l1-contracts';
import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { type Address, type Hex, createPublicClient, createWalletClient, hexToBytes, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../../lib/aws_env.js';
import { runAsScript } from '../../lib/entrypoint.js';
import {
  EnvState,
  PLACEHOLDER_DEPOSIT_POOL,
  PLACEHOLDER_RESOLVER_L2_ADDRESS,
  ccipChallengeGatewayUrl,
  ccipGatewayUrl,
} from '../../lib/env_state.js';
import type { StepOpts } from '../cli_args.js';

/**
 * Creates the env's single resolver record, owned by the resolver-record-owner key. The record's
 * `depositPool` and `l2Address` are sentinel placeholders — `resolverSignup` only requires them
 * non-zero and never dereferences them before a version exists. Every version deploy re-points the
 * record to its real Pool and L2 publishing account at cutover (`updateResolverDepositPool` /
 * `updateResolverL2Address`); the publishing account is version-scoped, so it is not known here.
 *
 * `url` is the CCIP gateway template (env-stable), `depositFeeStore` is the env-shared store, and
 * `stealthPublicKey` is the resolver circuit key's public point. Idempotent: a no-op once a record
 * exists for the owner. The record's challenge URL (two-step CCIP test flow) is also pointed at the
 * gateway's /challenge route; `ops:set-ccip-challenge --disable` turns the flow back off.
 *
 * When a domain-owner multisig is configured (`--domain-owner-multisig 0x…` or the shared
 * `domain-owner-multisig` SSM param), the step then hands `AccountRegistry.domainOwner` from the hot
 * signing EOA to it. Idempotent on the current domainOwner.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  if (!isAwsEnv(env)) {
    throw new Error(`resolver-signup: requires an AWS env (dev/staging/prod), got --env ${env}.`);
  }
  const state = EnvState.forEnv(env);

  const [registry, depositFeeStore] = await Promise.all([state.getAccountRegistry(), state.getDepositFeeStore()]);
  if (!registry || !depositFeeStore) {
    throw new Error('no env AccountRegistry / DepositFeeStore recorded — run the env-contracts step first.');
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

  const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });

  const existing = await readResolver(publicClient, registry as Address, owner.address);
  if (existing.url && existing.url.length > 0) {
    console.log(`Resolver record for ${owner.address} already exists (url=${existing.url}).`);
  } else {
    // Public point of the resolver circuit key — what resolveWithProof binds the proof's resolver key to.
    const publicKey = Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(hexToBytes(circuitKey as Hex), false));
    const url = ccipGatewayUrl(serviceBase);

    console.error(`Signing up resolver ${owner.address}: url=${url} feeStore=${depositFeeStore} (placeholder pool)`);
    await resolverSignup(wallet, publicClient, registry as Address, {
      stealthPublicKey: publicKey.toCoordinates(),
      l2Address: PLACEHOLDER_RESOLVER_L2_ADDRESS as Hex,
      url,
      depositPool: PLACEHOLDER_DEPOSIT_POOL as Address,
      depositFeeStore: depositFeeStore as Address,
    });
    console.error('Resolver signup confirmed.');
  }

  // Challenge-flow (test instrumentation) URL: keep the record pointed at the gateway's /challenge route.
  const challengeUrl = ccipChallengeGatewayUrl(serviceBase);
  const existingChallengeUrl = await readResolverChallengeUrl(publicClient, registry as Address, owner.address);
  if (existingChallengeUrl === challengeUrl) {
    console.log(`Resolver challenge URL already set (${challengeUrl}).`);
  } else {
    console.error(`Setting resolver challenge URL to ${challengeUrl}...`);
    await updateResolverChallengeURL(wallet, publicClient, registry as Address, challengeUrl);
    console.error('Resolver challenge URL set.');
  }

  const multisig = parseStringFlag(process.argv, 'domain-owner-multisig') ?? (await state.getDomainOwnerMultisig());
  if (multisig) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(multisig)) {
      throw new Error(`domain-owner-multisig '${multisig}' is not a 20-byte 0x address.`);
    }
    const currentOwner = await readDomainOwner(publicClient, registry as Address);
    const hotOwner = privateKeyToAccount((await state.domainOwnerKey()) as Hex);
    if (currentOwner.toLowerCase() === multisig.toLowerCase()) {
      console.log(`AccountRegistry.domainOwner already at the multisig (${multisig}); skipping transfer.`);
    } else if (currentOwner.toLowerCase() !== hotOwner.address.toLowerCase()) {
      throw new Error(
        `AccountRegistry.domainOwner is ${currentOwner}, neither the hot signing EOA (${hotOwner.address}) nor the ` +
          `configured multisig (${multisig}) — refusing to guess; transfer it by hand.`,
      );
    } else {
      const hotWallet = createWalletClient({ account: hotOwner, chain, transport: http(l1RpcUrl) });
      console.error(`Transferring AccountRegistry.domainOwner ${hotOwner.address} → ${multisig}...`);
      await transferDomainOwnership(hotWallet, publicClient, registry as Address, multisig as Address);
      console.error('Domain ownership transferred.');
    }
  }
}

runAsScript(import.meta.url, run);
