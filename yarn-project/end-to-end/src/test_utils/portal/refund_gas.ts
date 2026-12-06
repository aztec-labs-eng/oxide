import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';

import { OxidePortalAbi } from '@oxide/l1-contracts';

import { getAbiItem } from 'viem';

const WITHDRAWAL_OR_REFUND_EVENT = getAbiItem({ abi: OxidePortalAbi, name: 'WithdrawalOrRefund' });
const WITHDRAWAL_FLOW = 0;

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
  const exitLogs = await l1Client.getLogs({
    address: portalAddress.toString(),
    event: WITHDRAWAL_OR_REFUND_EVENT,
    fromBlock,
  });
  const logs = exitLogs.filter(log => log.args.flow !== WITHDRAWAL_FLOW);
  if (logs.length === 0) {
    logger.warn(`[refund-gas] ${label}: no refund WithdrawalOrRefund log found since block ${fromBlock}`);
    return undefined;
  }
  const txHash = logs[logs.length - 1].transactionHash!;
  const receipt = await l1Client.getTransactionReceipt({ hash: txHash });
  logger.info(`[refund-gas] ${label}: real refund tx gasUsed=${receipt.gasUsed} (includes real Honk verification)`);
  return receipt.gasUsed;
}
