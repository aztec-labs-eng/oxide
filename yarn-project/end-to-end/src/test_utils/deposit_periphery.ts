import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  AccountMetadataRegistryAbi,
  NameRegistryAbi,
  defaultForwardingTableFees,
  readSIPAImplementations,
} from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

import { deployTestForwardingTable } from './deposit/forwarding_table.js';
import { waitForL1 } from './l1/l1.js';

// The registry only accepts on-curve public keys. Callers of this module never resolve a name, so the operator
// entry just needs some valid point: the secp256k1 generator.
const SECP256K1_G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};

export interface DepositPeriphery {
  resolverOperator: EthAddress;
  accountMetadataRegistry: EthAddress;
  /** The table that lists `token` at `portal` for the deposit and the registration factory. */
  forwardingTable: EthAddress;
  depositSIPAImplementation: EthAddress;
  registrationSIPAImplementation: EthAddress;
}

export async function deployDepositPeriphery(
  l1Client: ExtendedViemWalletClient,
  args: {
    nameRegistry: EthAddress;
    depositSIPAFactory: EthAddress;
    registrationSIPAFactory: EthAddress;
    portal: EthAddress;
    token: Address;
    rollupVersion: bigint;
    resolverUrl: string;
  },
): Promise<DepositPeriphery> {
  // A SIPA reaches the portal through the forwarding table in its args, so the table lists the token for each
  // factory.
  const publicClient = l1Client as unknown as PublicClient;
  const factories = {
    depositSIPAFactory: args.depositSIPAFactory.toString() as Address,
    registrationSIPAFactory: args.registrationSIPAFactory.toString() as Address,
  };
  const forwardingTable = await deployTestForwardingTable(l1Client, publicClient, {
    rollupVersion: args.rollupVersion,
    rows: [{ token: args.token, portal: args.portal.toString() as Address }],
    fees: defaultForwardingTableFees(factories),
  });
  const { depositSIPAImplementation, registrationSIPAImplementation } = await readSIPAImplementations(
    publicClient,
    factories,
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
          oxidePortal: forwardingTable,
        },
      ],
    }),
  );

  return {
    resolverOperator,
    accountMetadataRegistry: EthAddress.fromString(accountMetadataRegistry),
    forwardingTable: EthAddress.fromString(forwardingTable),
    depositSIPAImplementation: EthAddress.fromString(depositSIPAImplementation),
    registrationSIPAImplementation: EthAddress.fromString(registrationSIPAImplementation),
  };
}
