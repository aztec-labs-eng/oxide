import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  AccountMetadataRegistryAbi,
  NameRegistryAbi,
  deployDepositFeeStore,
  deploySIPAImplementations,
} from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

import { waitForL1 } from './l1.js';

// The registry only accepts on-curve public keys. Callers of this module never resolve a name, so the operator
// entry just needs some valid point: the secp256k1 generator.
const SECP256K1_G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};

export interface DepositPeriphery {
  depositFeeStore: EthAddress;
  depositSIPAImplementation: EthAddress;
  resolverOperator: EthAddress;
  accountMetadataRegistry: EthAddress;
}

export async function deployDepositPeriphery(
  l1Client: ExtendedViemWalletClient,
  args: {
    nameRegistry: EthAddress;
    sipaFactory: EthAddress;
    depositPool: EthAddress;
    rollupVersion: bigint;
    resolverUrl: string;
  },
): Promise<DepositPeriphery> {
  const depositFeeStore = await deployDepositFeeStore(l1Client);
  // The intent implementations carry the pool and the fee store, so deploying and blessing them is what puts both
  // in the sweep path. No SIPA names either.
  const { depositSIPAImplementation } = await deploySIPAImplementations(l1Client, l1Client as unknown as PublicClient, {
    sipaFactory: args.sipaFactory.toString() as Address,
    depositPool: args.depositPool.toString() as Address,
    depositFeeStore: depositFeeStore.toString() as Address,
    rollupVersion: args.rollupVersion,
  });
  const resolverOperator = EthAddress.fromString(l1Client.account.address);

  const accountMetadataRegistry = await l1Client.readContract({
    address: args.nameRegistry.toString() as Address,
    abi: NameRegistryAbi,
    functionName: 'accountMetadataRegistry',
  });
  await waitForL1(
    l1Client,
    await l1Client.writeContract({
      address: accountMetadataRegistry,
      abi: AccountMetadataRegistryAbi,
      functionName: 'setResolverOperator',
      args: [
        {
          publicKey: SECP256K1_G,
          l2Address: `0x${'11'.repeat(32)}`,
          url: args.resolverUrl,
          oxidePortal: args.depositPool.toString() as Address,
          depositFeeStore: depositFeeStore.toString() as Address,
        },
      ],
    }),
  );

  return {
    depositFeeStore,
    depositSIPAImplementation: EthAddress.fromString(depositSIPAImplementation),
    resolverOperator,
    accountMetadataRegistry: EthAddress.fromString(accountMetadataRegistry),
  };
}
