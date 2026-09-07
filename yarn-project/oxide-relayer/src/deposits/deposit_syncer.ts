import { EthAddress } from '@aztec/aztec.js/addresses';
import { type Logger, createLogger } from '@aztec/foundation/log';

import { TestERC20Abi } from '@oxide/l1-contracts';
import { addressKey } from '@oxide/watcher-lib/address-key';
import type { CursorStore } from '@oxide/watcher-lib/cursor';
import { type TransferEvent, TransferIngester } from '@oxide/watcher-lib/ingester';
import type { SanctionsList } from '@oxide/watcher-lib/sanctions';

import type { PublicClient } from 'viem';

import type { RelayerTelemetry } from '../relayer_telemetry.js';
import { type L1LogCursor, LogCursorSources, type PendingSIPASweep, type StateStore } from '../state/types.js';

/** How stale a SIPA's last balance check must be before it's due for periodic revalidation. */
const DEFAULT_FULL_REVALIDATION_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Cap on SIPAs balance-checked per poll so a large known-SIPA set doesn't burst RPC calls on one tick. */
const DEFAULT_MAX_BALANCE_CHECKS_PER_POLL = 50;

export interface DepositSyncerDeps {
  publicClient: PublicClient;
  store: StateStore;
  /** Tokens a SIPA may be funded with; one ingester scans them all under a single discovery cursor. */
  tokens: EthAddress[];
  chainId: bigint;
  /** L1 network name keying the discovery cursor. */
  networkName: string;
  /** Max blocks per `eth_getLogs` call. */
  logWindow: bigint;
  /** Screens the sender of every deposit into a known SIPA; a listed sender blocks the SIPA. */
  sanctionsList: SanctionsList;
  fullRevalidationIntervalMs?: number;
  maxBalanceChecksPerPoll?: number;
  maxReorgDepth?: bigint;
  telemetry?: RelayerTelemetry;
  logger?: Logger;
}

/**
 * Discovers sweepable SIPA/token targets. Performs per-SIPA `balanceOf` checks across every watched token, once for
 * a newly discovered SIPA and then periodically to catch any missed transfer logs. Ingested `Transfer` logs are
 * matched against known SIPAs with an indexed DB lookup.
 */
export class DepositSyncer {
  private readonly log: Logger;

  constructor(private readonly deps: DepositSyncerDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:deposit-syncer');
  }

  /** Returns how many nonzero balance checks or transfer logs made a target pending or worth rechecking. */
  async runOnce(): Promise<number> {
    const observedFromBalances = await this.checkDueBalances();

    let matched = 0;
    const ingester = new TransferIngester({
      publicClient: this.deps.publicClient,
      cursorStore: this.cursorStore(),
      tokens: this.deps.tokens,
      window: this.deps.logWindow,
      maxReorgDepth: this.deps.maxReorgDepth,
      log: this.log,
      onEvents: async events => {
        matched += await this.recordMatches(events);
      },
      onReorg: block => this.dropOrphanedTriggers(block),
    });
    const { number: chainTip, hash: chainTipHash } = await this.deps.publicClient.getBlock({ blockTag: 'latest' });
    await ingester.ingestUpTo(chainTip, chainTipHash);

    return observedFromBalances + matched;
  }

  /**
   * Checks `balanceOf` for every watched token on SIPAs never checked or checked before the revalidation cutoff. A
   * SIPA is only marked checked once every token's check fully succeeds.
   */
  private async checkDueBalances(): Promise<number> {
    const cutoff = new Date(
      Date.now() - (this.deps.fullRevalidationIntervalMs ?? DEFAULT_FULL_REVALIDATION_INTERVAL_MS),
    );
    const limit = this.deps.maxBalanceChecksPerPoll ?? DEFAULT_MAX_BALANCE_CHECKS_PER_POLL;
    const due = await this.deps.store.listSIPAsDueForBalanceCheck(cutoff, limit);

    let observed = 0;
    for (const address of due) {
      for (const token of this.deps.tokens) {
        const balance = await this.readBalance(token, address);
        if (balance === 0n) {
          continue;
        }
        const target = this.pendingTarget(token, address);
        // Revalidation runs on a long interval, so a funded SIPA that is already queued arrives here again with
        // nothing changed. Only a target the store did not hold is news.
        const scheduled = (await this.deps.store.getPendingSIPASweep(target)) === undefined;
        await this.deps.store.upsertPendingSIPASweep(target);
        await this.deps.store.recordSIPASweepTrigger({
          triggerId: this.balanceTriggerId(token, address),
          sipa: target.sipa,
          token: target.token,
          source: 'balance',
          chainId: this.deps.chainId,
          balance,
        });
        const fields = {
          event: 'deposit_sweep_queued',
          source: 'balance',
          balance: balance.toString(),
          sipa: target.sipa.toString().toLowerCase(),
          token: target.token.toString().toLowerCase(),
        };
        if (!scheduled) {
          this.log.debug('SIPA still holds tokens on L1; the sweep is already scheduled', fields);
          continue;
        }
        this.log.info('SIPA holds tokens on L1; scheduling deposit sweep', fields);
        observed++;
      }
      await this.deps.store.markSIPABalanceChecked(address);
    }
    return observed;
  }

  /**
   * Matches ingested transfer recipients against known SIPAs with one indexed DB lookup for the whole batch, and
   * screens each matching transfer's sender. This is the earliest gate: it blocks a listed sender before a sweep
   * is queued. The funder scan at sweep time reads the same transfers again, because its window follows the tip.
   * @returns how many matching transfers were acted on: queued for a sweep, or blocked.
   */
  private async recordMatches(events: TransferEvent[]): Promise<number> {
    const recipients = dedupeAddresses(events.map(e => e.recipient));
    const matched = await this.deps.store.findKnownUnblockedSIPAs(recipients);
    if (matched.length === 0) {
      return 0;
    }
    const matchedKeys = new Set(matched.map(addressKey));
    let recorded = 0;
    for (const event of events) {
      const recipientKey = addressKey(event.recipient);
      if (!matchedKeys.has(recipientKey)) {
        continue;
      }
      // The funder gates only count transfers with value > 0; a zero-value transfer forged from a listed
      // address must not block the SIPA, and it funds nothing, so it queues nothing.
      if (event.value === 0n) {
        continue;
      }
      if (this.deps.sanctionsList.isListed(event.sender)) {
        matchedKeys.delete(recipientKey);
        await this.blockSIPA(event);
        recorded++;
        continue;
      }
      const target = this.pendingTarget(event.token, event.recipient);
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

  /** Blocks a SIPA for good: pending sweeps go with it, and the recipient's funds are only recoverable via the
   *  recovery kit. */
  private async blockSIPA(event: TransferEvent): Promise<void> {
    this.log.warn('L1 ERC20 Transfer into SIPA from a sanctioned address; blocking SIPA', {
      event: 'deposit_sweep_blocked',
      cause: 'non_compliant',
      l1Block: Number(event.block),
      l1TxHash: event.txHash,
      l1LogIndex: event.logIndex,
      sipa: event.recipient.toString().toLowerCase(),
      token: event.token.toString().toLowerCase(),
    });
    await this.deps.store.blockSIPA(event.recipient, 'non_compliant');
    this.deps.telemetry?.sweepOutcome('blocked');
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

  private async readBalance(token: EthAddress, address: EthAddress): Promise<bigint> {
    return (await this.deps.publicClient.readContract({
      address: token.toString(),
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [address.toString()],
    })) as bigint;
  }

  private pendingTarget(token: EthAddress, sipa: EthAddress): PendingSIPASweep {
    return { sipa, token };
  }

  private balanceTriggerId(token: EthAddress, sipa: EthAddress): string {
    return `balance:${this.deps.chainId}:${addressKey(token)}:${addressKey(sipa)}`;
  }

  private cursorKey(): Pick<L1LogCursor, 'source' | 'networkName' | 'address'> {
    return {
      source: LogCursorSources.l1TransferDiscovery,
      networkName: this.deps.networkName,
      // One cursor spans every watched token, so it is keyed by the zero address rather than a token.
      address: EthAddress.ZERO,
    };
  }
}

/** Dedupes by lowercased address string, keeping the first-seen `EthAddress` instance for each. */
function dedupeAddresses(addresses: EthAddress[]): EthAddress[] {
  const byKey = new Map<string, EthAddress>();
  for (const address of addresses) {
    const key = addressKey(address);
    if (!byKey.has(key)) {
      byKey.set(key, address);
    }
  }
  return [...byKey.values()];
}
