import { NO_FROM } from '@aztec-labs/aztec.js/account';
import { SponsoredFeePaymentMethod } from '@aztec-labs/aztec.js/fee';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { type AccountManager, ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { SPONSORED_FPC_SALT } from '@aztec-labs/constants';
import { SponsoredFPCContract } from '@aztec-labs/noir-contracts.js/SponsoredFPC';
import {
  type ContractInstanceWithAddress,
  getContractInstanceFromInstantiationParams,
} from '@aztec-labs/stdlib/contract';
import type { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

/**
 * Canonical SponsoredFPC fee payment for the ops scripts. Ops txs are sponsored — no fee juice bridging,
 * no L1 key; the deploy's own accounts keep paying from their bridged fee juice.
 */

/** The canonical SponsoredFPC instance (protocol salt, no constructor args). */
export function getSponsoredFPCInstance(): Promise<ContractInstanceWithAddress> {
  return getContractInstanceFromInstantiationParams(SponsoredFPCContract.artifact, {
    salt: new Fr(SPONSORED_FPC_SALT),
  });
}

/** Register the canonical SponsoredFPC with the wallet and return the payment method to pay txs with. */
export async function sponsoredFeePaymentMethod(
  node: AztecNode,
  wallet: EmbeddedWallet,
): Promise<SponsoredFeePaymentMethod> {
  const instance = await getSponsoredFPCInstance();
  if (!(await node.getContract(instance.address))) {
    throw new Error(`canonical SponsoredFPC is not deployed at ${instance.address.toString()} on this chain.`);
  }
  await wallet.registerContract(instance, SponsoredFPCContract.artifact);
  return new SponsoredFeePaymentMethod(instance.address);
}

/**
 * Deploy `account` with a sponsored fee when it is not initialized on the live rollup; no-op otherwise. An
 * initializerless account (the passkey test account) has no deployment tx: the wallet registered it at creation and
 * it is usable at once.
 */
export async function ensureAccountDeployedSponsored(
  alias: string,
  account: AccountManager,
  wallet: EmbeddedWallet,
  node: AztecNode,
): Promise<void> {
  if (!(await account.hasInitializer())) {
    console.log(`  ${alias} does not have an initializer; nothing to deploy.`);
    return;
  }
  const { initializationStatus } = await wallet.getContractMetadata(account.address);
  if (initializationStatus === ContractInitializationStatus.INITIALIZED) {
    console.log(`  ${alias} already deployed.`);
    return;
  }
  const paymentMethod = await sponsoredFeePaymentMethod(node, wallet);
  console.log(`  ${alias} not initialized on the live rollup; deploying (sponsored fee, real proof, ~10s)...`);
  const deployMethod = await account.getDeployMethod();
  const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { paymentMethod } });
  console.log(`  ${alias} deploy tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
}
