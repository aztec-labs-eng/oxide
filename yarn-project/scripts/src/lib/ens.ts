import { type Address, type PublicClient, parseAbi } from 'viem';
import { namehash } from 'viem/ens';

const ENS_V1_ABI = parseAbi(['function resolver(bytes32 node) view returns (address)']);
const ENS_V2_ABI = parseAbi(['function getResolver(string label) view returns (address)']);

/** Where an environment's ENS name is recorded. */
export interface EnsRecord {
  domain: string;
  registry: Address;
  version: 'v1' | 'v2';
}

/** Read the resolver named by an ENS record. */
export function readEnsResolver(client: PublicClient, record: EnsRecord): Promise<Address> {
  return record.version === 'v1'
    ? (client.readContract({
        address: record.registry,
        abi: ENS_V1_ABI,
        functionName: 'resolver',
        args: [namehash(record.domain)],
      }) as Promise<Address>)
    : (client.readContract({
        address: record.registry,
        abi: ENS_V2_ABI,
        functionName: 'getResolver',
        args: [record.domain.split('.')[0]],
      }) as Promise<Address>);
}
