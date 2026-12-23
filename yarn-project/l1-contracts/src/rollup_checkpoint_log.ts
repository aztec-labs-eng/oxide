import { RollupAbi } from '@aztec-foundation/l1-artifacts/RollupAbi';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  type Account,
  type Chain,
  type GetContractReturnType,
  type Hex,
  type PublicActions,
  type PublicClient,
  type Transport,
  type WalletClient,
  getContract,
} from 'viem';

/**
 * The checkpoint log of the Aztec rollup on L1: the proven and pending tips, and the root of L2 to L1 messages that each
 * checkpoint records. It is the `CheckpointLogReader` that `computeAuthorizationWitness` of `@oxide/oxide-client`
 * takes. Each read is one contract call; none reads event logs.
 */
export class RollupCheckpointLog {
  public readonly address: EthAddress;
  private readonly rollup: GetContractReturnType<typeof RollupAbi, RollupCheckpointLog['client']>;

  constructor(
    public readonly client: PublicClient | (WalletClient<Transport, Chain, Account> & PublicActions),
    rollupAddress: Hex | EthAddress,
  ) {
    this.address = rollupAddress instanceof EthAddress ? rollupAddress : EthAddress.fromString(rollupAddress);
    // The `RollupContract` of `@aztec-labs/ethereum` drops `outHash` from a checkpoint, so this reads the contract.
    this.rollup = getContract({ address: this.address.toString(), abi: RollupAbi, client });
  }

  getProvenCheckpointNumber(): Promise<bigint> {
    return this.rollup.read.getProvenCheckpointNumber();
  }

  getPendingCheckpointNumber(): Promise<bigint> {
    return this.rollup.read.getPendingCheckpointNumber();
  }

  async getCheckpointOutHash(checkpointNumber: bigint): Promise<Fr> {
    return Fr.fromHexString((await this.rollup.read.getCheckpoint([checkpointNumber])).outHash);
  }
}
