import { createExtendedL1Client, makeL1HttpTransport } from '@aztec/ethereum/client';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';

import type { Chain, FallbackTransport, HDAccount, HttpTransport, LocalAccount, PrivateKeyAccount } from 'viem';
import { createWalletClient, publicActions } from 'viem';

/** Public Flashbots Protect mainnet endpoint, in "fast" mode (shared with all registered builders). */
export const DEFAULT_FLASHBOTS_PROTECT_URL = 'https://rpc.flashbots.net/fast';

/** Protect only accepts submissions: `eth_sendRawTransaction`, including same-nonce timeout cancellations. */
const SUBMISSION_METHODS = new Set(['eth_sendRawTransaction']);

/** Routes `eth_sendRawTransaction` to `submissionUrl` and every other L1 RPC call to `readUrl`. */
export function createSplitL1Transport(readUrl: string, submissionUrl: string): FallbackTransport<HttpTransport[]> {
  const read = makeL1HttpTransport([readUrl]);
  const submit = makeL1HttpTransport([submissionUrl]);
  const split: FallbackTransport<HttpTransport[]> = params => {
    const readTransport = read(params);
    const submitTransport = submit(params);
    const request: typeof readTransport.request = args =>
      (SUBMISSION_METHODS.has(args.method) ? submitTransport : readTransport).request(args);
    return { ...readTransport, request };
  };
  return split;
}

/** Builds the relayer's signing L1 client, splitting submissions off to `submissionRpcUrl` when set. */
export function createRelayerL1Client(
  rpcUrl: string,
  submissionRpcUrl: string | undefined,
  account: HDAccount | PrivateKeyAccount | LocalAccount,
  chain: Chain,
): ExtendedViemWalletClient {
  if (!submissionRpcUrl) {
    return createExtendedL1Client([rpcUrl], account, chain);
  }
  return createWalletClient({
    account,
    chain,
    transport: createSplitL1Transport(rpcUrl, submissionRpcUrl),
  }).extend(publicActions);
}
