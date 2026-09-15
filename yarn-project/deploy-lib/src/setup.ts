import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { Contract } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode, NodeInfo } from '@aztec/aztec.js/node';
import { waitForNode } from '@aztec/aztec.js/node';
import type { AccountManager } from '@aztec/aztec.js/wallet';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { TeeRegistryContract } from '@oxide/l1-contracts/tee_registry.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import type { TeeSigner } from '@oxide/oxide-lib/types.js';

import oxideTokenJson from '../../../noir-projects/oxide_token_contract/target/oxide_token_contract-OxideToken.json' with { type: 'json' };
import * as accountStore from './account_store.js';
import * as env from './env.js';
import { ALIAS_FEE_JUICE_BRIDGE_AMOUNT, type FundingContext, ensureAccountFunded } from './fee_juice.js';
import { withL1PriorityFee } from './l1_fees.js';
import { withResilientReads } from './resilient_node.js';
import { loadTeeSigner } from './tee.js';

export interface ScriptContext {
  node: AztecNode;
  info: NodeInfo;
  wallet: EmbeddedWallet;
  l1Client: ExtendedViemWalletClient;
  accounts: Record<string, AccountManager>;
  teeSigner: TeeSigner;
  /** OxidePortal handle (set when `portal: true`). */
  portal: OxidePortalContract;
  /** TeeRegistry handle (set when `teeRegistry: true`). */
  teeRegistry: TeeRegistryContract;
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
  /** Build a `OxidePortalContract` handle from `env.portalAddress()`. Implies `l1: true`. */
  portal?: boolean;
  /** Build a `TeeRegistryContract` handle from `env.teeRegistryAddress()`. Implies `l1: true`. */
  teeRegistry?: boolean;
  /** Register the L2 oxide-token contract with the wallet and expose it as `ctx.l2Token`. */
  l2Token?: boolean;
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

  const wallet = await EmbeddedWallet.create(node, {
    ephemeral: true,
    pxe: { proverEnabled: info.realProofs },
  });

  const accounts: Record<string, AccountManager> = {};
  for (const alias of opts.aliases ?? []) {
    const stored = accountStore.load(alias);
    accounts[alias] = await wallet.createSchnorrAccount(
      stored.secret,
      stored.salt,
      deriveSchnorrSigningKey(stored.secret),
    );
    console.log(`  loaded ${alias} → ${stored.address.toString()}`);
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
  if (opts.l1 || opts.portal || opts.tee || opts.teeRegistry) {
    const ethHost = env.ethereumHost();
    const chain = createEthereumChain([ethHost], info.l1ChainId);
    l1Client = createExtendedL1Client([ethHost], env.l1PrivateKey(), withL1PriorityFee(chain.chainInfo));
    console.log(`L1 sender: ${l1Client.account.address}`);
  }

  let portal: OxidePortalContract | undefined;
  let teeRegistry: TeeRegistryContract | undefined;
  if (opts.portal || opts.tee) {
    const portalAddr = env.portalAddress();
    portal = new OxidePortalContract(l1Client!, portalAddr);
    console.log(`L1 portal: ${portalAddr}`);
  }
  if (opts.teeRegistry) {
    const teeRegistryAddr = env.teeRegistryAddress();
    teeRegistry = new TeeRegistryContract(l1Client!, teeRegistryAddr);
    console.log(`L1 TeeRegistry: ${teeRegistryAddr}`);
  }

  let teeSigner: TeeSigner | undefined;
  if (opts.tee) {
    teeSigner = await loadTeeSigner(portal!);
    console.log(`TEE signer: eth=${teeSigner.ethAddress.toString()}`);
  }

  let l2Token: Contract | undefined;
  if (opts.l2Token) {
    const l2TokenAddress = env.l2TokenAddress();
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
    teeRegistry: teeRegistry!,
    l2Token: l2Token!,
  };
}

/**
 * Resolve `alias` to a Schnorr account that is deployed on the live rollup and holds fee juice.
 * Reuses the persisted keypair when present, generates a fresh one otherwise, and in both cases
 * bridges juice and deploys claim-and-pay if the account is not already initialized there (see
 * {@link ensureAccountFunded}). Returns once the account is usable.
 *
 * A generated keypair is persisted before the bridge, not after the deploy: the bridge's pending
 * claim is stored against the alias, and the claim secret is the only spend path for the funds it
 * moves. Saving first means a crash mid-bridge leaves a resumable alias rather than an orphaned one.
 */
export async function getOrCreateAccount(alias: string, ctx: FundingContext): Promise<AccountManager> {
  if (accountStore.exists(alias)) {
    const stored = accountStore.load(alias);
    const account = await ctx.wallet.createSchnorrAccount(
      stored.secret,
      stored.salt,
      deriveSchnorrSigningKey(stored.secret),
    );
    console.log(`  loaded ${alias} → ${stored.address.toString()}`);
    await ensureAccountFunded(alias, account, ctx, accountStore.claimStore(alias), {
      bridgeAmount: ALIAS_FEE_JUICE_BRIDGE_AMOUNT,
    });
    return account;
  }

  const secret = Fr.random();
  const salt = Fr.random();
  const account = await ctx.wallet.createSchnorrAccount(secret, salt, deriveSchnorrSigningKey(secret));
  console.log(`  generated ${alias} → ${account.address.toString()}`);
  accountStore.save(alias, secret, salt, account.address);
  await ensureAccountFunded(alias, account, ctx, accountStore.claimStore(alias), {
    bridgeAmount: ALIAS_FEE_JUICE_BRIDGE_AMOUNT,
  });
  return account;
}
