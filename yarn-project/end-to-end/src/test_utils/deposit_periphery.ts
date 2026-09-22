import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { AccountMetadataRegistryAbi, NameRegistryAbi, deploySIPAImplementations } from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

import { waitForL1 } from './l1.js';
import { RESOLVER_OPERATOR_BN254_G1, RESOLVER_OPERATOR_BN254_G2 } from './name_resolution.js';

export interface DepositPeriphery {
  resolverOperator: EthAddress;
  accountMetadataRegistry: EthAddress;
  /** The intent implementations serving `portal`'s rollup version, deployed against it and blessed. */
  depositSIPAImplementation: EthAddress;
  registrationSIPAImplementation: EthAddress;
}

export async function deployDepositPeriphery(
  l1Client: ExtendedViemWalletClient,
  args: {
    nameRegistry: EthAddress;
    sipaFactory: EthAddress;
    portal: EthAddress;
    resolverUrl: string;
  },
): Promise<DepositPeriphery> {
  // The portal reaches a SIPA as an implementation immutable, so the implementations are what puts it in the
  // path — and they only sweep once blessed.
  const { depositSIPAImplementation, registrationSIPAImplementation } = await deploySIPAImplementations(
    l1Client,
    l1Client as unknown as PublicClient,
    {
      sipaFactory: args.sipaFactory.toString() as Address,
      portal: args.portal.toString() as Address,
      nameRegistry: args.nameRegistry.toString() as Address,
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
          // Callers of this module never resolve a name; the registry only needs a valid BN254 pair.
          bn254KeyG1: RESOLVER_OPERATOR_BN254_G1,
          bn254KeyG2: RESOLVER_OPERATOR_BN254_G2,
          l2Address: `0x${'11'.repeat(32)}`,
          url: args.resolverUrl,
          oxidePortal: args.portal.toString() as Address,
        },
      ],
    }),
  );

  return {
    resolverOperator,
    accountMetadataRegistry: EthAddress.fromString(accountMetadataRegistry),
    depositSIPAImplementation: EthAddress.fromString(depositSIPAImplementation),
    registrationSIPAImplementation: EthAddress.fromString(registrationSIPAImplementation),
  };
}
