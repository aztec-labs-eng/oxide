import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode, NodeInfo } from '@aztec-labs/aztec.js/node';
import { waitForNode } from '@aztec-labs/aztec.js/node';
import type { AccountManager } from '@aztec-labs/aztec.js/wallet';
import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { MULTI_CALL_3_ADDRESS } from '@aztec-labs/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';

import { OxidePortalAbi, TestERC20Abi } from '@oxide/l1-contracts';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import type { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { registerOxideToken } from '@oxide/oxide-client/token.js';
import type { RegisteredTeeSigner } from '@oxide/oxide-client/types.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import type { OxideTokenImmutables } from '@oxide/oxide-lib/token_immutables.js';

import type { PublicClient } from 'viem';

import * as accountStore from './account_store.js';
import * as env from './env.js';
import { ALIAS_FEE_JUICE_BRIDGE_AMOUNT, type FundingContext, ensureAccountFunded } from './fee_juice.js';
import { withL1PriorityFee } from './l1_fees.js';
import { PasskeyTestEmbeddedWallet } from './passkey_test_account/index.js';
import { withResilientReads } from './resilient_node.js';
import { loadTeeSigner } from './tee.js';

export interface ScriptContext {
  node: AztecNode;
  info: NodeInfo;
  wallet: PasskeyTestEmbeddedWallet;
  l1Client: ExtendedViemWalletClient;
  /** The alias accounts, passkey test accounts (see {@link loadAliasAccount}). */
  accounts: Record<string, AccountManager>;
  teeSigner: RegisteredTeeSigner;
  /** OxidePortal handle (set when `portal: true`). */
  portal: OxidePortalContract;
  /** Oxide-token L2 contract registered with the wallet (set when `l2Token: true`). */
  l2Token: OxideTokenContract;
}

export interface SetupOptions {
  /** Aliases to load from .accounts/ and register with the wallet. */
  aliases?: string[];
  /** Build the L1 viem client. Off by default (only mint+deposit / withdraw need it). */
  l1?: boolean;
  /** Load the TEE signer from env. */
  tee?: boolean;
  /** Build a `OxidePortalContract` handle. Implies `l1: true`. */
  portal?: boolean;
  portalAddress?: EthAddress;
  /** Register the selected L2 oxide-token contract with the wallet and expose it as `ctx.l2Token`. */
  l2Token?: boolean;
  l2TokenAddress?: AztecAddress;
  /** The `TeeRegistry` the L2 token trusts. Defaults to `TEE_REGISTRY_ADDRESS`. */
  teeRegistry?: EthAddress;
}

export async function setupContext(opts: SetupOptions = {}): Promise<ScriptContext> {
  const nodeUrl = env.nodeUrl();
  console.log(`Aztec node: ${nodeUrl}`);
  // Wrap the node so every downstream wait (the wallet's internal waitForTx,
  // waitForL1ToL2MessageReady) tolerates transient RPC blips against the public testnet.
  const node = withResilientReads(createNodeClient({ url: nodeUrl, apiKey: env.nodeApiKey() }));
  await waitForNode(node);
  const info = await node.getNodeInfo();
  console.log(`  version=${info.nodeVersion} l1ChainId=${info.l1ChainId} rollupVersion=${info.rollupVersion}`);

  const wallet = await PasskeyTestEmbeddedWallet.create(node, {
    ephemeral: true,
    pxe: { proverEnabled: info.realProofs },
  });

  const accounts: Record<string, AccountManager> = {};
  for (const alias of opts.aliases ?? []) {
    accounts[alias] = await loadAliasAccount(alias, wallet);
  }

  // Register every other stored alias as a sender so the PXE can derive
  // sender-aware tags for incoming notes from any of them. Without this, a
  // recipient-only PXE only scans self-tags and misses notes from other parties.
  const ownedAliases = new Set(Object.keys(accounts));
  for (const alias of accountStore.listAll()) {
    if (ownedAliases.has(alias)) {
      continue;
    }
    const stored = accountStore.load(alias);
    await wallet.registerSender(stored.address, alias);
    console.log(`  registered sender ${alias} → ${stored.address.toString()}`);
  }

  let l1Client: ExtendedViemWalletClient | undefined;
  // `portal` needs the L1 client; `tee` needs the portal (the signer validates its attestation
  // against the portal's `TeeRegistry`); `l2Token` needs the portal (its immutables follow from it).
  // Auto-imply rather than make callers thread four flags.
  if (opts.l1 || opts.portal || opts.tee || opts.l2Token) {
    const ethHost = env.ethereumHost();
    const chain = createEthereumChain([ethHost], info.l1ChainId);
    l1Client = createExtendedL1Client([ethHost], env.l1PrivateKey(), withL1PriorityFee(chain.chainInfo));
    console.log(`L1 sender: ${l1Client.account.address}`);
  }

  let portal: OxidePortalContract | undefined;
  if (opts.portal || opts.tee || opts.l2Token) {
    const portalAddr = opts.portalAddress ?? env.portalAddress();
    portal = new OxidePortalContract(l1Client!, portalAddr);
    console.log(`L1 portal: ${portalAddr}`);
  }

  let teeSigner: RegisteredTeeSigner | undefined;
  if (opts.tee) {
    const fleetSigner = await loadTeeSigner(portal!);
    console.log(`TEE signer: eth=${fleetSigner.enclave.ethAddress.toString()}`);
    teeSigner = fleetSigner;
  }

  let l2Token: OxideTokenContract | undefined;
  if (opts.l2Token) {
    const l2TokenAddress = opts.l2TokenAddress ?? env.l2TokenAddress();
    const teeRegistry = opts.teeRegistry ?? EthAddress.fromString(env.teeRegistryAddress());
    const immutables = await l2TokenImmutablesOf(l1Client!, portal!, teeRegistry);
    l2Token = await registerOxideToken(wallet, immutables, l2TokenAddress);
    console.log(`L2 token: ${l2TokenAddress.toString()}`);
  }

  // l1Client / teeSigner / portal / l2Token are typed required so callers don't have to write `!` everywhere;
  // they're constructed conditionally and cast here. Asking for a field without the matching opt
  // is a caller bug.
  return {
    node,
    info,
    wallet,
    l1Client: l1Client!,
    accounts,
    teeSigner: teeSigner!,
    portal: portal!,
    l2Token: l2Token!,
  };
}

/**
 * Register the stored alias as a passkey test account in `wallet`. Refuses a store entry whose address does not
 * derive from the passkey test account contract: such an alias was created as a Schnorr account and must be
 * re-created.
 */
export async function loadAliasAccount(alias: string, wallet: PasskeyTestEmbeddedWallet): Promise<AccountManager> {
  const stored = accountStore.load(alias);
  const account = await wallet.createPasskeyTestAccount(stored.secret, stored.salt);
  if (!account.address.equals(stored.address)) {
    throw new Error(
      `Alias '${alias}' is stored at ${stored.address.toString()} but its secret derives the passkey test account ` +
        `${account.address.toString()}. The alias predates the current passkey test account address; re-create it with ` +
        `\`yarn workspace @oxide/scripts deploy:create-l2-account\`.`,
    );
  }
  console.log(`  loaded ${alias} → ${stored.address.toString()}`);
  return account;
}

/**
 * Resolve `alias` to a passkey test account that holds fee juice on the live rollup. Reuses the persisted keypair
 * when present, generates a fresh one otherwise, and in both cases bridges juice and claims it if the account has
 * none (see {@link ensureAccountFunded}). Returns once the account is usable.
 *
 * A generated keypair is persisted before the bridge, not after the claim: the bridge's pending
 * claim is stored against the alias, and the claim secret is the only spend path for the funds it
 * moves. Saving first means a crash mid-bridge leaves a resumable alias rather than an orphaned one.
 */
export async function getOrCreateAccount(alias: string, ctx: FundingContext): Promise<AccountManager> {
  if (accountStore.exists(alias)) {
    const account = await loadAliasAccount(alias, ctx.wallet);
    await ensureAccountFunded(alias, account, ctx, accountStore.claimStore(alias), {
      bridgeAmount: ALIAS_FEE_JUICE_BRIDGE_AMOUNT,
    });
    return account;
  }

  const secret = Fr.random();
  const salt = Fr.random();
  const account = await ctx.wallet.createPasskeyTestAccount(secret, salt);
  console.log(`  generated ${alias} → ${account.address.toString()}`);
  accountStore.save(alias, secret, salt, account.address);
  await ensureAccountFunded(alias, account, ctx, accountStore.claimStore(alias), {
    bridgeAmount: ALIAS_FEE_JUICE_BRIDGE_AMOUNT,
  });
  return account;
}

/** The L2 token's immutables, derived from its L1 portal and its `TeeRegistry`. */
export async function l2TokenImmutablesOf(
  client: Pick<PublicClient, 'multicall'>,
  portal: OxidePortalContract,
  teeRegistry: EthAddress,
): Promise<OxideTokenImmutables> {
  const underlying = (await portal.getUnderlying()).toString();
  const erc20 = { address: underlying, abi: TestERC20Abi } as const;
  const [name, symbol, decimals, maxNoteAmount] = await client.multicall({
    contracts: [
      { ...erc20, functionName: 'name' },
      { ...erc20, functionName: 'symbol' },
      { ...erc20, functionName: 'decimals' },
      { address: portal.address.toString(), abi: OxidePortalAbi, functionName: 'TX_AMOUNT_CAP' },
    ],
    allowFailure: false,
    multicallAddress: MULTI_CALL_3_ADDRESS,
  });
  return { portal: portal.address, teeRegistry, name, symbol, decimals, maxNoteAmount };
}
