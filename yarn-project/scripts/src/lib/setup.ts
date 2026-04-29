import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { NO_FROM } from '@aztec/aztec.js/account';
import { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode, NodeInfo } from '@aztec/aztec.js/node';
import { createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';
import type { AccountManager } from '@aztec/aztec.js/wallet';
import type { BlockHeader } from '@aztec/stdlib/tx';
import { EmbeddedWallet } from '@aztec/wallets/embedded';
import type { TeeSigner } from '@oxide/tee/signer.js';

import sponsoredFpcJson from '../../artifacts/sponsored_fpc_v4.2.0.json' with { type: 'json' };

import * as accountStore from './account_store.js';
import * as env from './env.js';
import { loadTeeSigner } from './tee.js';

export interface ScriptContext {
  node: AztecNode;
  info: NodeInfo;
  wallet: EmbeddedWallet;
  paymentMethod: SponsoredFeePaymentMethod;
  l1Client: ExtendedViemWalletClient;
  accounts: Record<string, AccountManager>;
  teeSigner?: TeeSigner;
}

export interface SetupOptions {
  /** Aliases to load from .accounts/ and register with the wallet. */
  aliases?: string[];
  /** Build the L1 viem client. Off by default (only mint+deposit / withdraw need it). */
  l1?: boolean;
  /** Load the TEE signer from env. */
  tee?: boolean;
}

export async function setupContext(opts: SetupOptions = {}): Promise<ScriptContext> {
  const nodeUrl = env.nodeUrl();
  console.log(`Aztec node: ${nodeUrl}`);
  const node = createAztecNodeClient(nodeUrl);
  await waitForNode(node);
  const info = await node.getNodeInfo();
  console.log(`  version=${info.nodeVersion} l1ChainId=${info.l1ChainId} rollupVersion=${info.rollupVersion}`);

  const wallet = await EmbeddedWallet.create(node, {
    ephemeral: true,
    pxe: { proverEnabled: info.realProofs },
  });

  const sponsoredFpcAddress = env.sponsoredFpcAddress();
  const sponsoredFpcArtifact = loadContractArtifact(sponsoredFpcJson as NoirCompiledContract);
  const localClass = await getContractClassFromArtifact(sponsoredFpcArtifact);
  const onChainInstance = await node.getContract(sponsoredFpcAddress);
  if (!onChainInstance) {
    throw new Error(`SponsoredFPC instance not registered at ${sponsoredFpcAddress.toString()}`);
  }
  if (!onChainInstance.currentContractClassId.equals(localClass.id)) {
    throw new Error('Pinned SponsoredFPC artifact class id does not match on-chain class id.');
  }
  await wallet.registerContract(onChainInstance, sponsoredFpcArtifact);
  const paymentMethod = new SponsoredFeePaymentMethod(sponsoredFpcAddress);

  const accounts: Record<string, AccountManager> = {};
  for (const alias of opts.aliases ?? []) {
    const stored = accountStore.load(alias);
    accounts[alias] = await wallet.createSchnorrAccount(stored.secret, stored.salt);
    console.log(`  loaded ${alias} → ${stored.address.toString()}`);
  }

  // Register every other stored alias as a sender so the PXE can derive
  // sender-aware tags for incoming notes from any of them. Without this, a
  // recipient-only PXE only scans self-tags and misses notes from third parties.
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
  if (opts.l1) {
    const ethHost = env.ethereumHost();
    const chain = createEthereumChain([ethHost], info.l1ChainId);
    l1Client = createExtendedL1Client([ethHost], env.l1PrivateKey(), chain.chainInfo);
    console.log(`L1 sender: ${l1Client.account.address}`);
  }

  let teeSigner: TeeSigner | undefined;
  if (opts.tee) {
    teeSigner = await loadTeeSigner(node);
    console.log(`TEE signer: eth=${teeSigner.ethAddress.toString()}`);
  }

  // The l1Client field is required on the type when requested; cast since we
  // only construct it conditionally.
  return {
    node,
    info,
    wallet,
    paymentMethod,
    l1Client: l1Client as ExtendedViemWalletClient,
    accounts,
    teeSigner,
  };
}

/** EmbeddedWallet hides `pxe` behind protected; this is the lone public-API gap we have to reach through. */
export function getSyncedBlockHeader(wallet: EmbeddedWallet): Promise<BlockHeader> {
  const pxeRef = wallet as unknown as { pxe: { getSyncedBlockHeader: () => Promise<BlockHeader> } };
  return pxeRef.pxe.getSyncedBlockHeader();
}

/**
 * If `alias` is already in `.accounts/`, register it with the wallet and return.
 * Otherwise, generate fresh keys, register, deploy via sponsored fee, persist, and return.
 */
export async function getOrCreateAccount(
  alias: string,
  wallet: EmbeddedWallet,
  paymentMethod: SponsoredFeePaymentMethod,
): Promise<AccountManager> {
  if (accountStore.exists(alias)) {
    const stored = accountStore.load(alias);
    const account = await wallet.createSchnorrAccount(stored.secret, stored.salt);
    console.log(`  loaded ${alias} → ${stored.address.toString()}`);
    return account;
  }

  const secret = Fr.random();
  const salt = Fr.random();
  const account = await wallet.createSchnorrAccount(secret, salt);
  console.log(`  generated ${alias} → ${account.address.toString()}, deploying (sponsored, real proof, ~10s)...`);
  const deployMethod = await account.getDeployMethod();
  const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { paymentMethod } });
  console.log(`  ${alias} deploy tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  accountStore.save(alias, secret, salt, account.address);
  return account;
}
