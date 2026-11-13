import { getPublicClient } from '@aztec/ethereum/client';
import { InboxContract, OutboxContract } from '@aztec/ethereum/contracts';
import { createLogger } from '@aztec/foundation/log';
import { makeBackoff, retry } from '@aztec/foundation/retry';

import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import type { CaptureSources, InboxMessage, InboxMessageSource } from './capture.js';

/** L1 blocks per `MessageSent` query. Public RPCs cap the range of a log query, so the scan is paged. */
const L1_LOG_PAGE = 10_000n;

/** Seconds to wait before each retry of an L1 read. Public RPCs rate-limit a long run of reads. */
const L1_RETRY_WAITS_S = [1, 2, 4, 8, 16, 32];

type Backoff = () => Generator<number, void, unknown>;

const l1Backoff: Backoff = () => makeBackoff(L1_RETRY_WAITS_S);

/** Retries an L1 read. It logs no error, because an RPC error can hold the URL and its key. */
function retryL1<T>(read: () => Promise<T>, name: string, backoff: ReturnType<Backoff>): Promise<T> {
  return retry(read, name, backoff, logger, true);
}

const logger = createLogger('snapshot-service:capture-sources');

/**
 * Wires a capture to a live archival node and an L1 RPC. The node gets `nodeApiKey` as an `x-api-key` header.
 */
export async function createCaptureSources(
  nodeUrl: string,
  l1RpcUrl: string,
  nodeApiKey?: string,
): Promise<CaptureSources> {
  const node = createNodeClient({ url: nodeUrl, apiKey: nodeApiKey });
  const { l1ChainId, l1ContractAddresses } = await node.getNodeInfo();
  const l1Client = getPublicClient({ l1RpcUrls: [l1RpcUrl], l1ChainId });
  const rpcChainId = await l1Client.getChainId();
  if (rpcChainId !== l1ChainId) {
    throw new Error(
      `L1 RPC at ${l1RpcUrl} reports chain id ${rpcChainId}, but the node reports ${l1ChainId}. They are not the ` +
        `same chain.`,
    );
  }

  // The L1 reads are pinned to the L1 head observed here, so the Inbox scan and the Outbox roots come from one L1
  // state. The chain is frozen by the time a snapshot is taken, so that head is past everything the capture needs.
  const l1BlockNumber = await l1Client.getBlockNumber();
  logger.info(
    `Reading L1 at block ${l1BlockNumber} (inbox ${l1ContractAddresses.inboxAddress}, outbox ` +
      `${l1ContractAddresses.outboxAddress})`,
  );
  const outbox = new OutboxContract(l1Client, l1ContractAddresses.outboxAddress);
  return {
    node,
    inbox: new InboxMessageScanner(new InboxContract(l1Client, l1ContractAddresses.inboxAddress)),
    outbox: {
      getRoots: epoch =>
        retryL1(() => outbox.getRoots(epoch, { blockNumber: l1BlockNumber }), 'Outbox roots read', l1Backoff()),
    },
    l1BlockNumber,
  };
}

/** Reads the L1 Inbox's `MessageSent` events, which carry every field the archiver's message store needs. */
export class InboxMessageScanner implements InboxMessageSource {
  constructor(
    private readonly inbox: Pick<InboxContract, 'getMessageSentEvents'>,
    private readonly backoff: Backoff = l1Backoff,
  ) {}

  async getMessages(fromL1Block: bigint, toL1Block: bigint): Promise<InboxMessage[]> {
    const messages: InboxMessage[] = [];
    for (let from = fromL1Block; from <= toL1Block; from += L1_LOG_PAGE) {
      const to = from + L1_LOG_PAGE - 1n > toL1Block ? toL1Block : from + L1_LOG_PAGE - 1n;
      const logs = await retryL1(() => this.inbox.getMessageSentEvents(from, to), 'Inbox log read', this.backoff());
      for (const log of logs) {
        messages.push({
          index: log.args.index,
          leaf: log.args.leaf,
          checkpointNumber: log.args.checkpointNumber,
          l1BlockNumber: log.l1BlockNumber,
          l1BlockHash: log.l1BlockHash,
          rollingHash: log.args.rollingHash,
        });
      }
    }
    // The event carries the index the Inbox assigned, and the store insists the indices arrive in order.
    return messages.sort((left, right) => (left.index === right.index ? 0 : left.index < right.index ? -1 : 1));
  }
}
