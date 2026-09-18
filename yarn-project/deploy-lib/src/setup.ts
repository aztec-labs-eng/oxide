import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Contract } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode, NodeInfo } from '@aztec/aztec.js/node';
import { waitForNode } from '@aztec/aztec.js/node';
import type { AccountManager } from '@aztec/aztec.js/wallet';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import type { TeeSigner } from '@oxide/oxide-lib/types.js';

import oxideTokenJson from '../../../noir-projects/oxide_token_contract/target/oxide_token_contract-OxideToken.json' with { type: 'json' };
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
  teeSigner: TeeSigner;
  /** OxidePortal handle (set when `portal: true`). */
  portal: OxidePortalContract;
  /** Oxide-token L2 contract registered with the wallet (set when `l2Token: true`). */
  l2Token: Contract;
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
  // against the on-chain binding). Auto-imply rather than make callers thread three flags.
  if (opts.l1 || opts.portal || opts.tee) {
    const ethHost = env.ethereumHost();
    const chain = createEthereumChain([ethHost], info.l1ChainId);
    l1Client = createExtendedL1Client([ethHost], env.l1PrivateKey(), withL1PriorityFee(chain.chainInfo));
    console.log(`L1 sender: ${l1Client.account.address}`);
  }

  let portal: OxidePortalContract | undefined;
  if (opts.portal || opts.tee) {
    const portalAddr = opts.portalAddress ?? env.portalAddress();
    portal = new OxidePortalContract(l1Client!, portalAddr);
    console.log(`L1 portal: ${portalAddr}`);
  }

  let teeSigner: TeeSigner | undefined;
  if (opts.tee) {
    teeSigner = await loadTeeSigner(portal!);
    console.log(`TEE signer: eth=${teeSigner.ethAddress.toString()}`);
  }

  let l2Token: Contract | undefined;
  if (opts.l2Token) {
    const l2TokenAddress = opts.l2TokenAddress ?? env.l2TokenAddress();
    const l2TokenInstance = await node.getContract(l2TokenAddress);
    if (!l2TokenInstance) {
      throw new Error(`L2 token instance not registered at ${l2TokenAddress.toString()}`);
    }
    const l2TokenArtifact = loadContractArtifact(oxideTokenJson as NoirCompiledContract);
    await wallet.registerContract(l2TokenInstance, l2TokenArtifact);
    l2Token = Contract.at(l2TokenAddress, l2TokenArtifact, wallet);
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
        `${account.address.toString()}. The alias predates the passkey test account; re-create it with ` +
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
