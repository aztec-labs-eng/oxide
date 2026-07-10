import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { NO_FROM } from '@aztec/aztec.js/account';
import { Contract } from '@aztec/aztec.js/contracts';
import type { FeePaymentMethod } from '@aztec/aztec.js/fee';
import { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode, NodeInfo } from '@aztec/aztec.js/node';
import { createAztecNodeClient, waitForNode } from '@aztec/aztec.js/node';
import { type AccountManager, ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { getContractClassFromArtifact } from '@aztec/stdlib/contract';
import { EmbeddedWallet } from '@aztec/wallets/embedded';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import type { TeeSigner } from '@oxide/oxide-lib/types.js';

import oxideTokenJson from '../../../../noir-projects/oxide_token_contract/target/oxide_token_contract-OxideToken.json' with { type: 'json' };
import sponsoredFpcJson from '../../artifacts/sponsored_fpc_5.0.0-nightly.20260708.json' with { type: 'json' };
import * as accountStore from './account_store.js';
import * as env from './env.js';
import { withResilientReads } from './resilient_node.js';
import { loadTeeSigner } from './tee.js';

export interface ScriptContext {
  node: AztecNode;
  info: NodeInfo;
  wallet: EmbeddedWallet;
  /** Undefined on fee-juice envs, where senders pay from their own fee-juice balance. */
  paymentMethod: FeePaymentMethod | undefined;
  l1Client: ExtendedViemWalletClient;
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
  /** Build a `OxidePortalContract` handle from `env.portalAddress()`. Implies `l1: true`. */
  portal?: boolean;
  /** Register the L2 oxide-token contract with the wallet and expose it as `ctx.l2Token`. */
  l2Token?: boolean;
  /** How L2 txs pay (the env profile's `feePayment`). `sponsored` (default) validates + registers
   *  the pinned SponsoredFPC; `fee-juice` skips it and leaves `paymentMethod` undefined. */
  feePayment?: 'sponsored' | 'fee-juice';
}

export async function setupContext(opts: SetupOptions = {}): Promise<ScriptContext> {
  const nodeUrl = env.nodeUrl();
  console.log(`Aztec node: ${nodeUrl}`);
  // Wrap the node so every downstream wait (the wallet's internal waitForTx,
  // waitForL1ToL2MessageReady) tolerates transient RPC blips against the public testnet.
  const node = withResilientReads(createAztecNodeClient(nodeUrl));
  await waitForNode(node);
  const info = await node.getNodeInfo();
  console.log(`  version=${info.nodeVersion} l1ChainId=${info.l1ChainId} rollupVersion=${info.rollupVersion}`);

  const wallet = await EmbeddedWallet.create(node, {
    ephemeral: true,
    pxe: { proverEnabled: info.realProofs },
  });

  let paymentMethod: FeePaymentMethod | undefined;
  if ((opts.feePayment ?? 'sponsored') === 'sponsored') {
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
    paymentMethod = new SponsoredFeePaymentMethod(sponsoredFpcAddress);
  }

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
  if (opts.l1 || opts.portal || opts.tee) {
    const ethHost = env.ethereumHost();
    const chain = createEthereumChain([ethHost], info.l1ChainId);
    l1Client = createExtendedL1Client([ethHost], env.l1PrivateKey(), chain.chainInfo);
    console.log(`L1 sender: ${l1Client.account.address}`);
  }

  let portal: OxidePortalContract | undefined;
  if (opts.portal || opts.tee) {
    const portalAddr = env.portalAddress();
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
    paymentMethod,
    l1Client: l1Client!,
    accounts,
    teeSigner: teeSigner!,
    portal: portal!,
    l2Token: l2Token!,
  };
}

/**
 * Deploy a Schnorr account on the live rollup, but only when it is not already
 * initialized there. The `.accounts/` store and SSM cache hold key material — a persisted keypair does
 * not imply the account contract is live on the rollup the node currently serves. A clean-room run
 * rebuilds anvil and the rollup while those caches survive, so an account deployed against the prior
 * rollup is a stale handle: its constructor (which emits the Schnorr signing-key note the entrypoint
 * reads) never ran on the fresh rollup. Sending any tx from it then fails private execution with
 * `Failed to get a note`. Gating on `getContractMetadata().initializationStatus` keeps provisioning
 * idempotent against the live rollup: deploy when UNINITIALIZED, no-op when already INITIALIZED.
 *
 * An undefined `paymentMethod` pays from the account's own fee-juice balance — only valid for an
 * account that already holds bridged juice (fee-juice envs claim-and-pay at first deploy instead).
 */
export async function ensureAccountDeployed(
  alias: string,
  account: AccountManager,
  wallet: EmbeddedWallet,
  paymentMethod: FeePaymentMethod | undefined,
): Promise<void> {
  const { initializationStatus } = await wallet.getContractMetadata(account.address);
  if (initializationStatus === ContractInitializationStatus.INITIALIZED) {
    return;
  }
  console.log(`  ${alias} not initialized on the live rollup; deploying (real proof, ~10s)...`);
  const deployMethod = await account.getDeployMethod();
  const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { paymentMethod } });
  console.log(`  ${alias} deploy tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
}

/**
 * Resolve `alias` to a deployed Schnorr account. Reuses the persisted keypair when present, generates
 * a fresh one otherwise, and in both cases deploys it on the live rollup if it is not already
 * initialized there (see {@link ensureAccountDeployed}). Returns once the account is usable.
 */
export async function getOrCreateAccount(
  alias: string,
  wallet: EmbeddedWallet,
  paymentMethod: FeePaymentMethod | undefined,
): Promise<AccountManager> {
  if (accountStore.exists(alias)) {
    const stored = accountStore.load(alias);
    const account = await wallet.createSchnorrAccount(
      stored.secret,
      stored.salt,
      deriveSchnorrSigningKey(stored.secret),
    );
    console.log(`  loaded ${alias} → ${stored.address.toString()}`);
    await ensureAccountDeployed(alias, account, wallet, paymentMethod);
    return account;
  }

  const secret = Fr.random();
  const salt = Fr.random();
  const account = await wallet.createSchnorrAccount(secret, salt, deriveSchnorrSigningKey(secret));
  console.log(`  generated ${alias} → ${account.address.toString()}`);
  await ensureAccountDeployed(alias, account, wallet, paymentMethod);
  accountStore.save(alias, secret, salt, account.address);
  return account;
}
