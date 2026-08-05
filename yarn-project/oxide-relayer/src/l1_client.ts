import { createExtendedL1Client } from '@aztec/ethereum/client';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';

import {
  type Chain,
  type EIP1193RequestFn,
  type Transport,
  createTransport,
  createWalletClient,
  http,
  publicActions,
} from 'viem';
import type { LocalAccount } from 'viem/accounts';

export interface RelayerL1ClientOptions {
  /** RPC for everything except raw sends: reads, gas estimates, receipts, nonce queries. */
  l1RpcUrl: string;
  /**
   * Private submission RPC (e.g. Flashbots Protect). When set, `eth_sendRawTransaction` goes here and every
   * other method goes to `l1RpcUrl`. Unset falls back to a plain client over `l1RpcUrl`.
   */
  submissionRpcUrl?: string;
  account: LocalAccount;
  chain?: Chain;
}

/**
 * The wallet client the relayer signs and broadcasts with. With a `submissionRpcUrl` the transport routes
 * `eth_sendRawTransaction` to it, so every send site inside L1TxUtils submits privately while reads and
 * estimates keep using the public L1 RPC.
 */
export function createRelayerL1Client(opts: RelayerL1ClientOptions): ExtendedViemWalletClient {
  if (!opts.submissionRpcUrl) {
    return createExtendedL1Client([opts.l1RpcUrl], opts.account, opts.chain);
  }
  return createWalletClient({
    account: opts.account,
    chain: opts.chain,
    transport: createRoutingTransport(opts.l1RpcUrl, opts.submissionRpcUrl),
  }).extend(publicActions) as ExtendedViemWalletClient;
}

/** Route `eth_sendRawTransaction` to the submission RPC and everything else to the L1 RPC. */
export function createRoutingTransport(l1RpcUrl: string, submissionRpcUrl: string): Transport {
  return opts => {
    const l1 = http(l1RpcUrl, { batch: false })(opts);
    const submission = http(submissionRpcUrl, { batch: false })(opts);
    const request: EIP1193RequestFn = args =>
      args.method === 'eth_sendRawTransaction' ? submission.request(args as never) : l1.request(args as never);
    return createTransport({
      key: 'relayerRouting',
      name: 'Relayer routing transport',
      type: 'relayerRouting',
      request,
    });
  };
}
