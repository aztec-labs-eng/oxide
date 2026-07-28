import { EthAddress } from '@aztec/aztec.js/addresses';
import { type Logger, createLogger } from '@aztec/foundation/log';

import { TestERC20Abi } from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

import { type L1LogCursor, LogCursorSources, type PendingSIPASweep, type StateStore } from '../state/types.js';

const DEFAULT_LOG_WINDOW = 50n;

type TransferLog = {
  transactionHash: `0x${string}` | null;
  blockNumber: bigint | null;
  logIndex: number | null;
  args: {
    to?: Address;
  };
};

export interface DepositSyncerDeps {
  publicClient: PublicClient;
  store: StateStore;
  /** Tokens a SIPA may be funded with; each is scanned separately and carries its own discovery cursor. */
  tokens: EthAddress[];
  chainId: bigint;
  /** L1 network name keying the discovery cursor. */
  networkName: string;
  logWindow?: bigint;
  logger?: Logger;
}

/**
 * Discovers sweepable SIPA/token targets. Newly seen SIPAs are checked with `balanceOf`; after the transfer cursor is
 * initialized, ERC20 `Transfer` logs only act as wake-up signals for later deposits or top-ups.
 */
export class DepositSyncer {
  /** `token:sipa` pairs already balance-checked. Keyed by pair: a SIPA needs one bootstrap per watched token. */
  private readonly initialized = new Set<string>();
  private readonly log: Logger;

  constructor(private readonly deps: DepositSyncerDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:deposit-syncer');
  }

  /** Returns how many nonzero balance checks or transfer logs made a target pending or worth rechecking. */
  async runOnce(): Promise<number> {
    const head = await this.deps.publicClient.getBlockNumber();

    const sipas = await this.deps.store.listKnownSIPAs();
    if (sipas.length === 0) {
      for (const token of this.deps.tokens) {
        await this.advanceCursor(token, head);
      }
      return 0;
    }

    // Blocked SIPAs (e.g. confirmed non-compliant) are never swept; retired ones can never be swept again.
    const blocked = new Set((await this.deps.store.listBlockedSIPAs()).map(a => a.toString().toLowerCase()));
    const allAddresses = sipas
      .filter(s => !s.retiredAt)
      .map(s => s.sipa.toString())
      .filter(a => !blocked.has(a.toLowerCase()));

    let observed = 0;
    for (const token of this.deps.tokens) {
      observed += await this.runOnceForToken(token, allAddresses, head);
    }
    return observed;
  }

  private async runOnceForToken(token: EthAddress, addresses: Address[], head: bigint): Promise<number> {
    const cursor = await this.deps.store.getL1Cursor(this.cursorKey(token));

    let observed = await this.bootstrapNewSIPAs(token, addresses);
    for (const a of addresses) {
      this.initialized.add(this.initKey(token, a));
    }

    if (cursor) {
      // Forward scan token transfers and match watched SIPAs locally.
      const from = cursor.blockNumber + 1n;
      if (head >= from) {
        observed += await this.scanRange(token, addresses, from, head);
      }
    }

    await this.advanceCursor(token, head);
    return observed;
  }

  private async bootstrapNewSIPAs(token: EthAddress, addresses: Address[]): Promise<number> {
    let observed = 0;
    for (const address of addresses.filter(a => !this.initialized.has(this.initKey(token, a)))) {
      const balance = await this.readBalance(token, address);
      if (balance === 0n) {
        continue;
      }
      const target = this.pendingTarget(token, address);
      await this.deps.store.upsertPendingSIPASweep(target);
      await this.deps.store.recordSIPASweepTrigger({
        triggerId: this.balanceTriggerId(token, address),
        sipa: target.sipa,
        token: target.token,
        source: 'balance',
        chainId: this.deps.chainId,
        balance,
      });
      this.log.info('Known SIPA already holds tokens on L1 (first balance check); scheduling deposit sweep', {
        event: 'deposit_sweep_queued',
        source: 'balance',
        balance: balance.toString(),
        sipa: target.sipa.toString().toLowerCase(),
        token: target.token.toString().toLowerCase(),
      });
      observed++;
    }
    return observed;
  }

  private async readBalance(token: EthAddress, address: Address): Promise<bigint> {
    return (await this.deps.publicClient.readContract({
      address: token.toString(),
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [address],
    })) as bigint;
  }

  private async scanRange(
    token: EthAddress,
    toAddresses: Address[],
    fromBlock: bigint,
    toBlock: bigint,
  ): Promise<number> {
    const window = this.deps.logWindow ?? DEFAULT_LOG_WINDOW;
    // TODO(GK-738): match transfer recipients via an indexed DB lookup instead of holding every SIPA in memory.
    const watched = new Set(toAddresses.map(a => a.toLowerCase()));
    let inserted = 0;
    for (let lo = fromBlock; lo <= toBlock; lo += window) {
      const hi = lo + window - 1n > toBlock ? toBlock : lo + window - 1n;
      inserted += await this.scanWindow(token, watched, lo, hi);
    }
    return inserted;
  }

  private async scanWindow(
    token: EthAddress,
    watched: Set<string>,
    fromBlock: bigint,
    toBlock: bigint,
  ): Promise<number> {
    const logs = await this.fetchTransferLogs(token, fromBlock, toBlock);
    const inserted = await this.recordWatchedTransfers(token, watched, logs);
    await this.advanceCursor(token, toBlock);
    return inserted;
  }

  private async recordWatchedTransfers(token: EthAddress, watched: Set<string>, logs: TransferLog[]): Promise<number> {
    let inserted = 0;
    for (const log of logs) {
      if (log.transactionHash === null || log.blockNumber === null || log.logIndex === null) {
        continue;
      }
      const recipient = log.args.to;
      if (!recipient || !watched.has(recipient.toLowerCase())) {
        continue;
      }
      const target = this.pendingTarget(token, recipient);
      await this.deps.store.upsertPendingSIPASweep(target, { wake: true });
      await this.deps.store.recordSIPASweepTrigger({
        triggerId: `transfer:${this.deps.chainId}:${log.transactionHash}:${log.logIndex}`,
        sipa: target.sipa,
        token: target.token,
        source: 'transfer',
        chainId: this.deps.chainId,
        block: log.blockNumber,
        txHash: log.transactionHash,
        logIndex: log.logIndex,
      });
      this.log.info('L1 ERC20 Transfer received at SIPA; scheduling deposit sweep', {
        event: 'deposit_sweep_queued',
        source: 'transfer',
        l1Block: Number(log.blockNumber),
        l1TxHash: log.transactionHash,
        l1LogIndex: log.logIndex,
        sipa: target.sipa.toString().toLowerCase(),
        token: target.token.toString().toLowerCase(),
      });
      inserted++;
    }
    return inserted;
  }

  private async fetchTransferLogs(token: EthAddress, fromBlock: bigint, toBlock: bigint): Promise<TransferLog[]> {
    return await this.deps.publicClient.getContractEvents({
      address: token.toString(),
      abi: TestERC20Abi,
      eventName: 'Transfer',
      fromBlock,
      toBlock,
    });
  }

  private pendingTarget(token: EthAddress, sipa: Address): PendingSIPASweep {
    return {
      sipa: EthAddress.fromString(sipa),
      token,
    };
  }

  private initKey(token: EthAddress, sipa: Address): string {
    return `${token.toString().toLowerCase()}:${sipa.toLowerCase()}`;
  }

  private balanceTriggerId(token: EthAddress, sipa: Address): string {
    return `balance:${this.deps.chainId}:${token.toString().toLowerCase()}:${sipa.toLowerCase()}`;
  }

  private cursorKey(token: EthAddress): Pick<L1LogCursor, 'source' | 'networkName' | 'address'> {
    return {
      source: LogCursorSources.l1TransferDiscovery,
      networkName: this.deps.networkName,
      address: token,
    };
  }

  private async advanceCursor(token: EthAddress, blockNumber: bigint): Promise<void> {
    await this.deps.store.upsertL1Cursor({
      ...this.cursorKey(token),
      blockNumber,
      lastPolledAt: new Date(),
    });
  }
}
