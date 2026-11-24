import { CctpBridgeRoute } from '@oxide/l1-contracts/cctp_bridge_on_withdraw.js';

import type { Hex } from 'viem';

import {
  CCTP_ETHEREUM_DOMAIN,
  type CctpApiOptions,
  type CctpFee,
  cctpGet,
  fetchCctpFees as fetchFees,
} from '../quotes/providers/cctp_api.js';
import type { CctpBridgeDestination } from './cctp_bridge.js';

export { CCTP_API_URL, type CctpApiOptions, type CctpFee } from '../quotes/providers/cctp_api.js';

export function fetchCctpFees(
  destination: Pick<CctpBridgeDestination, 'domain' | 'route'>,
  options: CctpApiOptions = {},
): Promise<CctpFee[]> {
  return fetchFees(
    { domain: destination.domain, hyperCoreDeposit: destination.route === CctpBridgeRoute.HyperCoreSpot },
    options,
  );
}

/** The fields of a `GET /v2/messages` entry that track a forwarded burn. */
export type CctpMessage = {
  status: 'pending_confirmations' | 'complete';
  forwardState: 'PENDING' | 'COMPLETE' | 'FAILED' | null;
  /** The destination-chain transaction that minted the USDC. */
  forwardTxHash: Hex | null;
  forwardErrorCode: string | null;
  delayReason: string | null;
};

/** The messages that `txHash` burned, or `undefined` while Circle has not indexed it. */
export async function fetchCctpMessages(txHash: Hex, options: CctpApiOptions = {}): Promise<CctpMessage[] | undefined> {
  const response = await cctpGet(`/v2/messages/${CCTP_ETHEREUM_DOMAIN}?transactionHash=${txHash}`, options);
  if (response.status === 404) {
    return undefined;
  }
  if (!response.ok) {
    throw new Error(`CCTP messages returned ${response.status}`);
  }
  const body = (await response.json()) as { messages: CctpMessage[] };
  return body.messages.map(message => ({
    status: message.status,
    forwardState: message.forwardState ?? null,
    forwardTxHash: message.forwardTxHash ?? null,
    forwardErrorCode: message.forwardErrorCode ?? null,
    delayReason: message.delayReason ?? null,
  }));
}
