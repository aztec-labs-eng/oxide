import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { AccountRegistryAbi, deployDepositFeeStore } from '@oxide/l1-contracts';

import type { Address } from 'viem';

import { waitForL1 } from './l1.js';

// The registry only accepts on-curve public keys. Callers of this module never resolve a name, so the resolver
// record just needs some valid point: the secp256k1 generator.
const SECP256K1_G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};

export interface DepositPeriphery {
  depositFeeStore: EthAddress;
  resolverOperator: EthAddress;
}

export async function deployDepositPeriphery(
  l1Client: ExtendedViemWalletClient,
  args: {
    accountRegistry: EthAddress;
    depositPool: EthAddress;
    resolverUrl: string;
  },
): Promise<DepositPeriphery> {
  const depositFeeStore = await deployDepositFeeStore(l1Client);
  const resolverOperator = EthAddress.fromString(l1Client.account.address);

  await waitForL1(
    l1Client,
    await l1Client.writeContract({
      address: args.accountRegistry.toString() as Address,
      abi: AccountRegistryAbi,
      functionName: 'updateResolverOperator',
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

  return { depositFeeStore, resolverOperator };
}
