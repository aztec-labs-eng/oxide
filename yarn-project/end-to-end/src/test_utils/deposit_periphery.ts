import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { AccountMetadataRegistryAbi, NameRegistryAbi, deploySIPAImplementations } from '@oxide/l1-contracts';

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
  resolverOperator: EthAddress;
  accountMetadataRegistry: EthAddress;
  /** The intent implementations serving `depositPool`'s rollup version, deployed against it and blessed. */
  depositSIPAImplementation: EthAddress;
  registrationSIPAImplementation: EthAddress;
}

export async function deployDepositPeriphery(
  l1Client: ExtendedViemWalletClient,
  args: {
    nameRegistry: EthAddress;
    sipaFactory: EthAddress;
    depositPool: EthAddress;
    /** The store `depositPool` was constructed with. `bless` refuses an implementation that disagrees with it. */
    depositFeeStore: EthAddress;
    resolverUrl: string;
  },
): Promise<DepositPeriphery> {
  const depositFeeStore = args.depositFeeStore;
  // The fee store reaches a SIPA as an implementation immutable, so the implementations are what puts it in the
  // path — and they only sweep once blessed.
  const { depositSIPAImplementation, registrationSIPAImplementation } = await deploySIPAImplementations(
    l1Client,
    l1Client as unknown as PublicClient,
    {
      sipaFactory: args.sipaFactory.toString() as Address,
      depositPool: args.depositPool.toString() as Address,
      depositFeeStore: depositFeeStore.toString() as Address,
    },
  );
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
    resolverOperator,
    accountMetadataRegistry: EthAddress.fromString(accountMetadataRegistry),
    depositSIPAImplementation: EthAddress.fromString(depositSIPAImplementation),
    registrationSIPAImplementation: EthAddress.fromString(registrationSIPAImplementation),
  };
}
