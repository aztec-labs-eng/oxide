import { type L1TxState, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';

/** Client surface needed for the mempool nonce check; satisfied by any viem client with public actions. */
interface NonceCountClient {
  getTransactionCount(args: { address: `0x${string}`; blockTag: 'latest' | 'pending' }): Promise<number>;
}

/**
 * NOT_MINED can be recorded while the tx is in fact still live: a timeout cancellation that failed to send (e.g.
 * rejected as an underpriced replacement) leaves the original in the mempool. Submitting fresh work then would land
 * at the next nonce, stacked behind it -- the exact duplication no submitter may produce. Callers must hold their
 * tx link and defer until the nonce either mines or drops out of the mempool.
 */
export async function txStillOccupiesNonce(
  client: NonceCountClient,
  account: string,
  state: L1TxState,
): Promise<boolean> {
  if (state.status !== TxUtilsState.NOT_MINED) {
    return false;
  }
  const address = account as `0x${string}`;
  const [latest, pending] = await Promise.all([
    client.getTransactionCount({ address, blockTag: 'latest' }),
    client.getTransactionCount({ address, blockTag: 'pending' }),
  ]);
  return latest <= state.nonce && pending > state.nonce;
}
