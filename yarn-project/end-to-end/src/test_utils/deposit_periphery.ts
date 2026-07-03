import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  MockVerifierAbi,
  MockVerifierBytecode,
  RegistryAbi,
  deployDepositFeeStore,
  deployRegistryAndSIPAFactory,
} from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

import { deploy, waitForL1 } from './l1.js';

export interface DepositPeriphery {
  verifier: Address;
  registry: Address;
  depositFeeStore: Address;
  resolver: Address;
}

export async function deployDepositPeriphery(
  l1Client: ExtendedViemWalletClient,
  publicClient: PublicClient,
  args: {
    depositPool: EthAddress;
    resolverUrl: string;
    verifier?: Address;
  },
): Promise<DepositPeriphery> {
  const verifier = args.verifier ?? (await deploy(l1Client, MockVerifierAbi, MockVerifierBytecode));
  const { registry } = await deployRegistryAndSIPAFactory(l1Client, publicClient, verifier, l1Client.account.address);
  const depositFeeStore = await deployDepositFeeStore(l1Client, EthAddress.fromString(l1Client.account.address));
  const depositFeeStoreAddress = depositFeeStore.toString() as Address;

  await waitForL1(
    l1Client,
    await l1Client.writeContract({
      address: registry,
      abi: RegistryAbi,
      functionName: 'resolverSignup',
      args: [
        {
          stealthPublicKey: { x: 1n, y: 2n },
          l2Address: `0x${'11'.repeat(32)}`,
          url: args.resolverUrl,
          depositPool: args.depositPool.toString() as Address,
          depositFeeStore: depositFeeStoreAddress,
        },
      ],
    }),
  );

  return {
    verifier,
    registry,
    depositFeeStore: depositFeeStoreAddress,
    resolver: l1Client.account.address,
  };
}
