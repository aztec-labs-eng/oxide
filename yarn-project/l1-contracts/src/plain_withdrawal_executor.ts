import type { ViemClient } from '@aztec/ethereum/types';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';

import { type GetContractReturnType, type Hex, getContract } from 'viem';

import { PlainWithdrawalExecutorAbi } from './artifacts.js';
import { OxidePortalContract } from './oxide_portal.js';

/** Typed handle for one Portal-bound PlainWithdrawalExecutor. */
export class PlainWithdrawalExecutorContract {
  public readonly address: EthAddress;
  private readonly executor: GetContractReturnType<typeof PlainWithdrawalExecutorAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.executor = getContract({ address, abi: PlainWithdrawalExecutorAbi, client });
  }

  getContract(): GetContractReturnType<typeof PlainWithdrawalExecutorAbi, ViemClient> {
    return this.executor;
  }

  @memoize
  async portal(): Promise<EthAddress> {
    return EthAddress.fromString(await this.executor.read.PORTAL());
  }

  @memoize
  async asset(): Promise<EthAddress> {
    return EthAddress.fromString(await this.executor.read.ASSET());
  }
}

/** Reject an executor that cannot settle withdrawals for the selected Portal. */
export async function assertPlainWithdrawalExecutorBinding(
  executor: PlainWithdrawalExecutorContract,
  portal: OxidePortalContract,
): Promise<void> {
  const [actualPortal, actualAsset, expectedAsset] = await Promise.all([
    executor.portal(),
    executor.asset(),
    portal.getUnderlying(),
  ]);
  if (!actualPortal.equals(portal.address)) {
    throw new Error(
      `PlainWithdrawalExecutor ${executor.address.toString()} pins Portal ${actualPortal.toString()}, ` +
        `but ${portal.address.toString()} is required.`,
    );
  }
  if (!actualAsset.equals(expectedAsset)) {
    throw new Error(
      `PlainWithdrawalExecutor ${executor.address.toString()} pins asset ${actualAsset.toString()}, ` +
        `but ${expectedAsset.toString()} is required.`,
    );
  }
}
