import { createEthereumChain } from '@aztec/ethereum/chain';

import { signingAccount } from '@oxide/deploy-lib/deployer_account.js';
import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { isUnfunded } from '@oxide/deploy-lib/funding.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import {
  PLACEHOLDER_DEPOSIT_POOL,
  PLACEHOLDER_RESOLVER_L2_ADDRESS,
  ResolverState,
  ccipGatewayUrl,
} from '@oxide/deploy-lib/resolver_state.js';
import { readDomainOwner, readResolver, resolverSignup, transferDomainOwnership } from '@oxide/l1-contracts';
import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';

import { type Address, type Hex, createPublicClient, createWalletClient, hexToBytes, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

/**
 * Creates the env's single resolver record, owned by the resolver-record-owner key. The record's
 * `depositPool` and `l2Address` are sentinel placeholders — `resolverSignup` only requires them
 * non-zero and never dereferences them before a version exists. Every version deploy re-points the
 * record to its real Pool and L2 publishing account at cutover (`updateResolverDepositPool` /
 * `updateResolverL2Address`); the publishing account is version-scoped, so it is not known here.
 *
 * `url` is the CCIP gateway template (env-stable), `depositFeeStore` is the env-shared store, and
 * `publicKey` is the resolver circuit key's public point. Idempotent: a no-op once a record
 * exists for the owner.
 *
 * The step then settles domain ownership. Where the profile supplies the domain owner there is nothing to
 * move — it only checks the chain against the recorded input. Where the env generates its own, a
 * configured EOA (`--domain-owner-transfer-to 0x…` or the `domain-owner-transfer-to` SSM param)
 * receives `AccountRegistry.domainOwner` from the hot signing EOA. Idempotent on the current domainOwner.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const state = ResolverState.forEnv(env);

  const [registry, depositFeeStore] = await Promise.all([state.getAccountRegistry(), state.getDepositFeeStore()]);
  if (!registry || !depositFeeStore) {
    throw new Error('no env AccountRegistry / DepositFeeStore recorded — run the env contracts step first.');
  }
  const [chainId, l1RpcUrl, owner, circuitKey, serviceBase] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    signingAccount(state, 'resolver-record-owner', () => state.resolverRecordOwnerKey()),
    state.resolverCircuitKey(),
    state.resolverServiceUrl(),
  ]);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });

  const existing = await readResolver(publicClient, registry as Address, owner.address);
  if (existing.url && existing.url.length > 0) {
    console.log(`Resolver record for ${owner.address} already exists (url=${existing.url}).`);
  } else {
    // Public point of the resolver circuit key — what resolveWithProof binds the proof's resolver key to.
    const publicKey = Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(hexToBytes(circuitKey as Hex), false));
    const url = ccipGatewayUrl(serviceBase);

    const wallet = createWalletClient({ account: owner, chain, transport: http(l1RpcUrl) });
    console.error(`Signing up resolver ${owner.address}: url=${url} feeStore=${depositFeeStore} (placeholder pool)`);
    await resolverSignup(wallet, publicClient, registry as Address, {
      publicKey: publicKey.toCoordinates(),
      l2Address: PLACEHOLDER_RESOLVER_L2_ADDRESS as Hex,
      url,
      depositPool: PLACEHOLDER_DEPOSIT_POOL as Address,
      depositFeeStore: depositFeeStore as Address,
    });
    console.error('Resolver signup confirmed.');
  }

  // On a `supplied` env the registry was already deployed to its final owner and we hold no key that
  // could move it; all that is left is to say whether the chain agrees with what we recorded.
  if (profileFor(env).domainOwner === 'supplied') {
    const [recorded, onChain] = await Promise.all([
      state.getDomainOwner(),
      readDomainOwner(publicClient, registry as Address),
    ]);
    if (recorded && recorded.toLowerCase() !== onChain.toLowerCase()) {
      console.error(`  WARNING: AccountRegistry.domainOwner is ${onChain}, not the recorded input ${recorded}.`);
    } else {
      console.log(`AccountRegistry.domainOwner is the supplied ${onChain}; nothing to transfer.`);
    }
    return;
  }

  const transferTo =
    parseStringFlag(process.argv, 'domain-owner-transfer-to') ?? (await state.getDomainOwnerTransferTo());
  if (transferTo) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(transferTo)) {
      throw new Error(`domain-owner-transfer-to '${transferTo}' is not a 20-byte 0x address.`);
    }
    // A name claim is `ECDSA.recover(...) == domainOwner` with no EIP-1271 fallback, so a contract owner
    // could never authorize one and the transfer is irreversible.
    const code = await publicClient.getCode({ address: transferTo as Address });
    if (code && code !== '0x') {
      throw new Error(
        `domain-owner-transfer-to ${transferTo} is a contract, and AccountRegistry checks a NameClaim with ` +
          `ECDSA.recover — it must be an EOA, or every claim after the transfer is unauthorizable.`,
      );
    }
    const currentOwner = await readDomainOwner(publicClient, registry as Address);
    const hotOwner = privateKeyToAccount((await state.domainOwnerKey()) as Hex);
    if (currentOwner.toLowerCase() === transferTo.toLowerCase()) {
      console.log(`AccountRegistry.domainOwner already at ${transferTo}; skipping transfer.`);
    } else if (currentOwner.toLowerCase() !== hotOwner.address.toLowerCase()) {
      throw new Error(
        `AccountRegistry.domainOwner is ${currentOwner}, neither the hot signing EOA (${hotOwner.address}) nor the ` +
          `configured ${transferTo} — refusing to guess; transfer it by hand.`,
      );
    } else {
      const hotWallet = createWalletClient({ account: hotOwner, chain, transport: http(l1RpcUrl) });
      console.error(`Transferring AccountRegistry.domainOwner ${hotOwner.address} → ${transferTo}...`);
      await transferDomainOwnership(hotWallet, publicClient, registry as Address, transferTo as Address);
      console.error('Domain ownership transferred.');
    }
  }
}

/** The env's contracts must exist, and the record owner must be reachable — the key policy admits a signer
 *  role and the CI deploy role, not an operator session, so this is where that surfaces. */
export function preconditions(opts: { env: Env }): Precondition[] {
  const state = ResolverState.forEnv(opts.env);
  return [
    {
      name: 'env-contracts-recorded',
      producedBy: 'resolver:contracts',
      check: async () => {
        const [registry, store] = await Promise.all([state.getAccountRegistry(), state.getDepositFeeStore()]);
        const missing = [registry ? '' : 'account-registry', store ? '' : 'deposit-fee-store'].filter(Boolean);
        return missing.length === 0 ? undefined : `missing ${missing.join(', ')} — run \`oxide resolver contracts\`.`;
      },
    },
    {
      name: 'record-owner-funded',
      producedBy: 'bootstrap:resolver',
      check: async () => {
        const address = await state.signingKeyAddress('resolver-record-owner');
        if (!address) {
          return undefined; // record-owner-published already says so.
        }
        return (await isUnfunded(await state.l1RpcUrl(), address))
          ? `resolver-record-owner ${address} is unfunded — it signs the record's creation.`
          : undefined;
      },
    },
    {
      name: 'record-owner-published',
      producedBy: 'bootstrap:resolver',
      check: async () =>
        (await state.signingKeyArn('resolver-record-owner')) || (await state.signingKeyAddress('resolver-record-owner'))
          ? undefined
          : 'no resolver-record-owner handle — apply the resolver 30-keys stack.',
    },
  ];
}

runAsScript(import.meta.url, run);
