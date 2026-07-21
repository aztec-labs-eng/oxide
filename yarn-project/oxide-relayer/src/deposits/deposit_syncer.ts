import { EthAddress } from '@aztec/aztec.js/addresses';
import { type Logger, createLogger } from '@aztec/foundation/log';

import { TestERC20Abi } from '@oxide/l1-contracts';
import type { CursorStore } from '@oxide/watcher-lib/reorg_cursor.js';
import { type TransferEvent, TransferIngester } from '@oxide/watcher-lib/transfer_ingester.js';

import type { PublicClient } from 'viem';

import { type L1LogCursor, LogCursorSources, type PendingSIPASweep, type StateStore } from '../state/types.js';

const DEFAULT_LOG_WINDOW = 50n;

/** How stale a SIPA's last balance check must be before it's due for periodic revalidation. */
const DEFAULT_FULL_REVALIDATION_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Cap on `balanceOf` checks per poll so a large known-SIPA set doesn't burst RPC calls on one tick. */
const DEFAULT_MAX_BALANCE_CHECKS_PER_POLL = 50;

export interface DepositSyncerDeps {
  publicClient: PublicClient;
  store: StateStore;
  /** Supported token whose `Transfer` logs are scanned (the Portal underlying for now). */
  token: EthAddress;
  chainId: bigint;
  /** L1 network name keying the discovery cursor. */
  networkName: string;
  logWindow?: bigint;
  fullRevalidationIntervalMs?: number;
  maxBalanceChecksPerPoll?: number;
  maxReorgDepth?: bigint;
  logger?: Logger;
}

/**
 * Discovers sweepable SIPA/token targets. A durable per-SIPA `balanceOf` check, run once for a newly discovered SIPA
 * and then periodically to catch anything a missed transfer log would otherwise leave unswept, covers balance
 * discovery. Ingested `Transfer` logs are matched against known SIPAs with an indexed DB lookup instead of holding
 * every SIPA in memory, and only wake a target that already has a matching pending sweep.
 */
export class DepositSyncer {
  private readonly log: Logger;

  constructor(private readonly deps: DepositSyncerDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:deposit-syncer');
  }

  /** Returns how many nonzero balance checks or transfer logs made a target pending or worth rechecking. */
  async runOnce(): Promise<number> {
    const observedFromBalances = await this.checkDueBalances();

    // The ingester is stateless between polls (the cursor is persisted in the store), so it's built per run to let
    // the match count accumulate in a local instead of instance state.
    let matched = 0;
    const ingester = new TransferIngester({
      publicClient: this.deps.publicClient,
      cursorStore: this.cursorStore(),
      tokens: [this.deps.token],
      window: this.deps.logWindow ?? DEFAULT_LOG_WINDOW,
      maxReorgDepth: this.deps.maxReorgDepth,
      log: this.log,
      onEvents: async events => {
        matched += await this.recordMatches(events);
      },
      onReorg: block => this.dropOrphanedTriggers(block),
    });
    const { number: chainTip, hash: chainTipHash } = await this.deps.publicClient.getBlock();
    await ingester.ingestUpTo(chainTip!, chainTipHash!);

    return observedFromBalances + matched;
  }

  /**
   * Checks `balanceOf` for SIPAs never checked or checked before the revalidation cutoff. A SIPA is only marked
   * checked once this fully succeeds, so a transient failure mid-batch leaves it due again on the next poll instead
   * of silently skipping it for a full revalidation cycle.
   */
  private async checkDueBalances(): Promise<number> {
    const cutoff = new Date(
      Date.now() - (this.deps.fullRevalidationIntervalMs ?? DEFAULT_FULL_REVALIDATION_INTERVAL_MS),
    );
    const limit = this.deps.maxBalanceChecksPerPoll ?? DEFAULT_MAX_BALANCE_CHECKS_PER_POLL;
    const due = await this.deps.store.listSIPAsDueForBalanceCheck(cutoff, limit);

    let observed = 0;
    for (const address of due) {
      const balance = await this.readBalance(address);
      if (balance > 0n) {
        const target = this.pendingTarget(address);
        await this.deps.store.upsertPendingSIPASweep(target);
        await this.deps.store.recordSIPASweepTrigger({
          triggerId: this.balanceTriggerId(address),
          sipa: target.sipa,
          token: target.token,
          source: 'balance',
          chainId: this.deps.chainId,
          balance,
        });
        this.log.info('SIPA holds tokens on L1; scheduling deposit sweep', {
          event: 'deposit_sweep_queued',
          source: 'balance',
          balance: balance.toString(),
          sipa: target.sipa.toString().toLowerCase(),
          token: target.token.toString().toLowerCase(),
        });
        observed++;
      }
      await this.deps.store.markSIPABalanceChecked(address);
    }
    return observed;
  }

  /**
   * Matches ingested transfer recipients against known SIPAs with one indexed DB lookup for the whole batch.
   * Returns the number of matching transfers recorded.
   */
  private async recordMatches(events: TransferEvent[]): Promise<number> {
    const recipients = dedupeAddresses(events.map(e => e.recipient));
    const matched = await this.deps.store.findKnownUnblockedSIPAs(recipients);
    if (matched.length === 0) {
      return 0;
    }
    const matchedKeys = new Set(matched.map(a => a.toString().toLowerCase()));
    let recorded = 0;
    for (const event of events) {
      if (!matchedKeys.has(event.recipient.toString().toLowerCase())) {
        continue;
      }
      const target = this.pendingTarget(event.recipient);
      await this.deps.store.upsertPendingSIPASweep(target, { wake: true });
      await this.deps.store.recordSIPASweepTrigger({
        triggerId: `transfer:${this.deps.chainId}:${event.txHash}:${event.logIndex}`,
        sipa: target.sipa,
        token: target.token,
        source: 'transfer',
        chainId: this.deps.chainId,
        block: event.block,
        txHash: event.txHash,
        logIndex: event.logIndex,
      });
      this.log.info('L1 ERC20 Transfer received at SIPA; scheduling deposit sweep', {
        event: 'deposit_sweep_queued',
        source: 'transfer',
        l1Block: Number(event.block),
        l1TxHash: event.txHash,
        l1LogIndex: event.logIndex,
        sipa: target.sipa.toString().toLowerCase(),
        token: target.token.toString().toLowerCase(),
      });
      recorded++;
    }
    return recorded;
  }

  /** A rewound reorg range invalidates any transfer triggers recorded from the blocks that got reorged out. */
  private async dropOrphanedTriggers(fromBlock: bigint): Promise<void> {
    const dropped = await this.deps.store.deleteSIPASweepTriggersFromBlock(fromBlock);
    if (dropped > 0) {
      this.log.warn(`L1 reorg: dropped ${dropped} sipa sweep trigger(s) at or above block ${fromBlock}`);
    }
  }

  private cursorStore(): CursorStore {
    const key = this.cursorKey();
    return {
      get: async () => {
        const cursor = await this.deps.store.getL1Cursor(key);
        return cursor?.blockHash ? { block: cursor.blockNumber, hash: cursor.blockHash } : undefined;
      },
      set: async ref => {
        await this.deps.store.upsertL1Cursor({
          ...key,
          blockNumber: ref.block,
          blockHash: ref.hash,
          lastPolledAt: new Date(),
        });
      },
    };
  }

  private async readBalance(address: EthAddress): Promise<bigint> {
    return (await this.deps.publicClient.readContract({
      address: this.deps.token.toString(),
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [address.toString()],
    })) as bigint;
  }

  private pendingTarget(sipa: EthAddress): PendingSIPASweep {
    return {
      sipa,
      token: this.deps.token,
    };
  }

  private balanceTriggerId(sipa: EthAddress): string {
    return `balance:${this.deps.chainId}:${this.deps.token.toString().toLowerCase()}:${sipa.toString().toLowerCase()}`;
  }

  private cursorKey(): Pick<L1LogCursor, 'source' | 'networkName' | 'address'> {
    return {
      source: LogCursorSources.l1TransferDiscovery,
      networkName: this.deps.networkName,
      address: this.deps.token,
    };
  }
}

/** Dedupes by lowercased address string, keeping the first-seen `EthAddress` instance for each. */
function dedupeAddresses(addresses: EthAddress[]): EthAddress[] {
  const byKey = new Map<string, EthAddress>();
  for (const address of addresses) {
    const key = address.toString().toLowerCase();
    if (!byKey.has(key)) {
      byKey.set(key, address);
    }
  }
  return [...byKey.values()];
}
