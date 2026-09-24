import { AztecAddress } from '@aztec/aztec.js/addresses';
import { type EventCursor, getPublicEvents } from '@aztec/aztec.js/events';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { TxHash } from '@aztec/stdlib/tx';

import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { fetchPublishedWithdrawals } from '@oxide/oxide-client/published_withdrawal.js';
import { computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';
import { extractL1Operations, l1OperationEventSelector } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type Address, type PublicClient, getAddress, parseAbi, parseAbiItem } from 'viem';

import type { L1Reader, L2Reader, MonitoredDeployment } from './operation_monitor.js';

const PORTAL_OUTBOX_ABI = parseAbi(['function OUTBOX() view returns (address)']);
const MESSAGE_CONSUMED_EVENT = parseAbiItem(
  'event MessageConsumed(uint256 indexed epoch, bytes32 indexed root, bytes32 indexed messageHash, uint256 leafId, uint256 numCheckpointsInEpoch)',
);
const SWAP_EXECUTED_EVENT = parseAbiItem('event SwapEscrowExecuted(address indexed escrow, address tipRecipient)');
const SWAP_RECOVERED_EVENT = parseAbiItem(
  'event SwapEscrowRecovered(address indexed token, address indexed target, uint256 amount)',
);

/** Reads Broadcaster operations and published withdrawals from an Aztec node. */
export function nodeL2Reader(node: AztecNode): L2Reader {
  let selector: Awaited<ReturnType<typeof l1OperationEventSelector>> | undefined;
  return {
    head: () => node.getBlockNumber(),
    provenBlock: () => node.getBlockNumber('proven'),
    async broadcastTxs(broadcaster, fromBlock, toBlock) {
      const txs = new Set<string>();
      let afterEvent: EventCursor | undefined;
      do {
        const { events, nextCursor } = await getPublicEvents(node, BroadcasterContract.events.L1Operation, {
          contractAddress: AztecAddress.fromStringUnsafe(broadcaster),
          fromBlock: BlockNumber(fromBlock),
          toBlock: BlockNumber(toBlock + 1),
          afterEvent,
        });
        for (const event of events) {
          if (event.metadata.txHash) {
            txs.add(event.metadata.txHash.toString());
          }
        }
        afterEvent = nextCursor;
      } while (afterEvent);
      return [...txs];
    },
    async operations(txHash) {
      const tx = await node.getTxByHash(TxHash.fromString(txHash));
      if (!tx) {
        return undefined;
      }
      selector ??= await l1OperationEventSelector();
      return extractL1Operations(tx, selector);
    },
    async withdrawalMessageHashes(txHash, deployment) {
      const { withdrawals } = await fetchPublishedWithdrawals(
        node,
        TxHash.fromString(txHash),
        AztecAddress.fromStringUnsafe(deployment.l2Token),
      );
      const portal = {
        l1Portal: EthAddress.fromString(deployment.portal),
        l1ChainId: deployment.chainId,
        l2Portal: AztecAddress.fromStringUnsafe(deployment.l2Token),
        rollupVersion: deployment.rollupVersion,
      };
      return withdrawals.map(withdrawal => computeWithdrawMessageHash(portal, withdrawal).toString());
    },
  };
}

/** Reads settlement evidence from L1 logs. */
export function viemL1Reader(client: PublicClient): L1Reader {
  const outboxes = new Map<string, Address>();
  const outboxOf = async (portal: string): Promise<Address> => {
    const key = portal.toLowerCase();
    const known = outboxes.get(key);
    if (known) {
      return known;
    }
    const outbox = getAddress(
      await client.readContract({ address: getAddress(portal), abi: PORTAL_OUTBOX_ABI, functionName: 'OUTBOX' }),
    );
    outboxes.set(key, outbox);
    return outbox;
  };
  return {
    headBlock: async () => Number(await client.getBlockNumber()),
    finalizedBlock: async () => Number((await client.getBlock({ blockTag: 'finalized' })).number),
    async withdrawalConsumed(portal, messageHash, fromBlock, toBlock) {
      const logs = await client.getLogs({
        address: await outboxOf(portal),
        event: MESSAGE_CONSUMED_EVENT,
        args: { messageHash: messageHash as `0x${string}` },
        fromBlock: BigInt(fromBlock),
        toBlock: BigInt(toBlock),
      });
      return logs.length > 0;
    },
    async swapSettled(factory, escrow, fromBlock, toBlock) {
      const range = { fromBlock: BigInt(fromBlock), toBlock: BigInt(toBlock) };
      const [executed, recovered] = await Promise.all([
        client.getLogs({
          address: getAddress(factory),
          event: SWAP_EXECUTED_EVENT,
          args: { escrow: getAddress(escrow) },
          ...range,
        }),
        client.getLogs({ address: getAddress(escrow), event: SWAP_RECOVERED_EVENT, ...range }),
      ]);
      return executed.length > 0 || recovered.length > 0;
    },
  };
}

/** The manifest deployments whose withdrawals ride L1 operations. */
export async function readMonitoredDeployments(
  manifestUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<MonitoredDeployment[]> {
  const response = await fetchFn(manifestUrl);
  if (!response.ok) {
    throw new Error(`deployment env manifest ${manifestUrl} returned HTTP ${response.status}`);
  }
  const document = (await response.json()) as { deployments?: Record<string, unknown>[] };
  return (document.deployments ?? [])
    .filter(entry => entry.withdrawalProtocol === 'l1-operation')
    .map(entry => ({
      portal: String(entry.portal),
      l2Broadcaster: String(entry.l2Broadcaster),
      l2Token: String(entry.l2Token),
      rollupVersion: BigInt(String(entry.rollupVersion)),
      chainId: BigInt(String(entry.chainId)),
      ...(typeof entry.swapEscrowFactory === 'string' ? { swapEscrowFactory: entry.swapEscrowFactory } : {}),
    }));
}
