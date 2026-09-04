// High-level reader for any deposit-flow subsidy manager.
import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { IDepositSubsidyManagerAbi } from './artifacts.js';
import { SIPAIntent } from './sipa_intent.js';

/// TS Wrapper around DepositSubsidyManager.sol
export class DepositSubsidyManagerContract {
  public readonly address: EthAddress;
  private readonly manager: GetContractReturnType<typeof IDepositSubsidyManagerAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.manager = getContract({ address, abi: IDepositSubsidyManagerAbi, client });
  }

  getContract(): GetContractReturnType<typeof IDepositSubsidyManagerAbi, ViemClient> {
    return this.manager;
  }

  /** `intent` is what the swept SIPA declares it does beyond bridging; it selects the gas row the quote is priced at. */
  async depositSubsidy(portal: EthAddress, token: EthAddress, fee: bigint, intent: SIPAIntent): Promise<bigint> {
    return await this.manager.read.depositSubsidy([portal.toString(), token.toString(), fee, intent]);
  }
}
