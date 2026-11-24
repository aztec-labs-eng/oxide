import type { Address, Hex, PublicClient, WalletClient } from 'viem';

import { AccountMetadataControllerAbi, RegistrationControllerAbi } from './artifacts.js';
import { maybeWaitForReceipt } from './write_receipt.js';

/** A controller's immutable registration fee: the whole fee a registration charges when no signed terms apply. */
export async function readRegistrationFee(publicClient: PublicClient, controller: Address): Promise<bigint> {
  return (await publicClient.readContract({
    address: controller,
    abi: RegistrationControllerAbi,
    functionName: 'REGISTRATION_FEE',
  })) as bigint;
}

export async function readRegistrationMin(publicClient: PublicClient, controller: Address): Promise<bigint> {
  return (await publicClient.readContract({
    address: controller,
    abi: RegistrationControllerAbi,
    functionName: 'REGISTRATION_MIN',
  })) as bigint;
}

/** Read through the destination decoder; callers must also bind the live metadata-registry pointer. */
export async function readMetadataStateHash(
  publicClient: PublicClient,
  controller: Address,
  owner: Address,
): Promise<Hex> {
  return await publicClient.readContract({
    address: controller,
    abi: AccountMetadataControllerAbi,
    functionName: 'metadataStateHash',
    args: [owner],
  });
}

/** Allows or removes a registration SIPA factory on the controller's whitelist (name registry owner gated). */
export async function setRegistrationFactory(
  walletClient: WalletClient,
  publicClient: PublicClient,
  controller: Address,
  sipaFactory: Address,
  allowed: boolean,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: controller,
    abi: RegistrationControllerAbi,
    functionName: 'setRegistrationFactory',
    args: [sipaFactory, allowed],
  } as any);
  await maybeWaitForReceipt(publicClient, hash, { waitForReceipt: true });
}
