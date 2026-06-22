import type { EthAddress } from '@aztec/aztec.js/addresses';

import { OxideTestERC20Abi } from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

import { LogCursorSources, type PendingSipaSweep, type StateStore } from '../state/types.js';

const DEFAULT_LOG_WINDOW = 10_000n;

/** Roughly one day of 12-second L1 blocks */
const NEW_SIPA_BACKSCAN_BLOCKS = 7_200n;

export interface SipaTransferWatcherDeps {
  publicClient: PublicClient;
  store: StateStore;
  /** Supported token whose `Transfer` logs are scanned (the Portal underlying for now). */
  token: EthAddress;
  chainId: bigint;
  /** L1 network name keying the discovery cursor. */
  networkName: string;
  /** First block to scan; defaults to 0. */
  startBlock?: bigint;
  logWindow?: bigint;
}

/**
 * Scans the supported token's `Transfer` logs for funds landing on a known SIPA, recording each as a
 * `PendingSipaSweep`. SIPAs first seen by this process are back-scanned over a recent L1 window so a
 * transfer that arrived before its SIPA became known is not missed.
 */
export class SipaTransferWatcher {
  private readonly scanned = new Set<string>();

  constructor(private readonly deps: SipaTransferWatcherDeps) {}

  /** Returns how many pending-sweep rows were inserted (idempotent re-inserts not counted twice by the store). */
  async runOnce(): Promise<number> {
    const head = await this.deps.publicClient.getBlockNumber();
    const start = this.deps.startBlock ?? 0n;

    const sipas = await this.deps.store.listKnownSipas();
    if (sipas.length === 0) {
      await this.advanceCursor(head);
      return 0;
    }
    const allAddresses = sipas.map(s => s.depositAddress as Address);

    const cursor = await this.deps.store.getL1Cursor(this.cursorKey());
    const from = cursor ? cursor.blockNumber + 1n : start;

    let inserted = 0;

    // Back-scan the already-covered range for SIPAs not yet seen this process.
    const newAddresses = allAddresses.filter(a => !this.scanned.has(a.toLowerCase()));
    const coveredTo = cursor ? cursor.blockNumber : start - 1n;
    if (newAddresses.length > 0 && coveredTo >= start) {
      const backscanFloor = coveredTo - NEW_SIPA_BACKSCAN_BLOCKS + 1n;
      const backscanFrom = backscanFloor > start ? backscanFloor : start;
      inserted += await this.scanRange(newAddresses, backscanFrom, coveredTo);
    }
    for (const a of allAddresses) {
      this.scanned.add(a.toLowerCase());
    }

    // Forward scan the new range for every known SIPA.
    if (head >= from) {
      inserted += await this.scanRange(allAddresses, from, head);
    }

    await this.advanceCursor(head);
    return inserted;
  }

  private async scanRange(toAddresses: Address[], fromBlock: bigint, toBlock: bigint): Promise<number> {
    const window = this.deps.logWindow ?? DEFAULT_LOG_WINDOW;
    let inserted = 0;
    for (let lo = fromBlock; lo <= toBlock; lo += window) {
      const hi = lo + window - 1n > toBlock ? toBlock : lo + window - 1n;
      const logs = await this.deps.publicClient.getContractEvents({
        address: this.deps.token.toString(),
        abi: OxideTestERC20Abi,
        eventName: 'Transfer',
        args: { to: toAddresses },
        fromBlock: lo,
        toBlock: hi,
      });
      for (const log of logs) {
        if (log.transactionHash === null || log.blockNumber === null || log.logIndex === null) {
          continue;
        }
        const sweep: PendingSipaSweep = {
          id: `${this.deps.chainId}:${log.transactionHash}:${log.logIndex}`,
          depositAddress: log.args.to!,
          token: this.deps.token.toString(),
          block: log.blockNumber,
          txHash: log.transactionHash,
          logIndex: log.logIndex,
        };
        await this.deps.store.upsertPendingSipaSweep(sweep);
        inserted++;
      }
    }
    return inserted;
  }

  private cursorKey(): { source: string; networkName: string; address: EthAddress } {
    return {
      source: LogCursorSources.l1TransferDiscovery,
      networkName: this.deps.networkName,
      address: this.deps.token,
    };
  }

  private async advanceCursor(blockNumber: bigint): Promise<void> {
    await this.deps.store.upsertL1Cursor({ ...this.cursorKey(), blockNumber, lastPolledAt: new Date() });
  }
}
