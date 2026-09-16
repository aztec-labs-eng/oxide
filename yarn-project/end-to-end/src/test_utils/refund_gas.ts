import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';

import { OxidePortalAbi } from '@oxide/l1-contracts';

import { getAbiItem } from 'viem';

const REFUND_EVENT = getAbiItem({ abi: OxidePortalAbi, name: 'Refund' });

/**
 * Captures the actual L1 gas of a refund tx that ran the REAL refund Honk verifier.
 */
export async function logRefundGas(
  l1Client: ExtendedViemWalletClient,
  portalAddress: EthAddress,
  fromBlock: bigint,
  label: string,
  logger: Logger,
): Promise<bigint | undefined> {
  const logs = await l1Client.getLogs({
    address: portalAddress.toString(),
    event: REFUND_EVENT,
    fromBlock,
  });
  if (logs.length === 0) {
    logger.warn(`[refund-gas] ${label}: no Refund log found since block ${fromBlock}`);
    return undefined;
  }
  const txHash = logs[logs.length - 1].transactionHash!;
  const receipt = await l1Client.getTransactionReceipt({ hash: txHash });
  logger.info(`[refund-gas] ${label}: real refund tx gasUsed=${receipt.gasUsed} (includes real Honk verification)`);
  return receipt.gasUsed;
}
