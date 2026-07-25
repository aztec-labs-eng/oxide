import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';

import { OxidePortalAbi } from '@oxide/l1-contracts';

import { getAbiItem } from 'viem';

const WITHDRAW_FROM_AZTEC_EVENT = getAbiItem({ abi: OxidePortalAbi, name: 'WithdrawFromAztec' });

/** Logs the L1 gas a refund tx spent, Honk verification included. */
export async function logRefundGas(
  l1Client: ExtendedViemWalletClient,
  portalAddress: EthAddress,
  fromBlock: bigint,
  label: string,
  logger: Logger,
): Promise<bigint | undefined> {
  const logs = await l1Client.getLogs({
    address: portalAddress.toString(),
    event: WITHDRAW_FROM_AZTEC_EVENT,
    fromBlock,
  });
  if (logs.length === 0) {
    logger.warn(`[refund-gas] ${label}: no WithdrawFromAztec log found since block ${fromBlock}`);
    return undefined;
  }
  const txHash = logs[logs.length - 1].transactionHash!;
  const receipt = await l1Client.getTransactionReceipt({ hash: txHash });
  logger.info(`[refund-gas] ${label}: refund tx gasUsed=${receipt.gasUsed} (includes Honk verification)`);
  return receipt.gasUsed;
}
