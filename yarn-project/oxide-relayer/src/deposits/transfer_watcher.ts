import type { EthAddress } from '@aztec/aztec.js/addresses';

import { OxideTestERC20Abi } from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

import { type L1LogCursor, LogCursorSources, type PendingSipaSweep, type StateStore } from '../state/types.js';

const DEFAULT_LOG_WINDOW = 10_000n;

export interface SipaTransferWatcherDeps {
  publicClient: PublicClient;
  store: StateStore;
  /** Supported token whose `Transfer` logs are scanned (the Portal underlying for now). */
  token: EthAddress;
  chainId: bigint;
  /** L1 network name keying the discovery cursor. */
  networkName: string;
  logWindow?: bigint;
}

/**
 * Discovers sweepable SIPA/token targets. Newly seen SIPAs are checked with `balanceOf`; after the transfer cursor is
 * initialized, ERC20 `Transfer` logs only act as wake-up signals for later deposits or top-ups.
 */
export class SipaTransferWatcher {
  private readonly initialized = new Set<string>();

  constructor(private readonly deps: SipaTransferWatcherDeps) {}

  /** Returns how many nonzero balance checks or transfer logs made a target pending or worth rechecking. */
  async runOnce(): Promise<number> {
    const head = await this.deps.publicClient.getBlockNumber();

    const sipas = await this.deps.store.listKnownSipas();
    if (sipas.length === 0) {
      await this.advanceCursor(head);
      return 0;
    }
    const allAddresses = sipas.map(s => s.depositAddress as Address);

    const cursor = await this.deps.store.getL1Cursor(this.cursorKey());

    let observed = await this.bootstrapNewSipas(allAddresses);
    for (const a of allAddresses) {
      this.initialized.add(a.toLowerCase());
    }

    if (!cursor) {
      await this.advanceCursor(head);
      return observed;
    }

    // Forward scan the new range for every known SIPA.
    const from = cursor.blockNumber + 1n;
    if (head >= from) {
      observed += await this.scanRange(allAddresses, from, head);
    }

    await this.advanceCursor(head);
    return observed;
  }

  private async bootstrapNewSipas(addresses: Address[]): Promise<number> {
    let observed = 0;
    for (const address of addresses.filter(a => !this.initialized.has(a.toLowerCase()))) {
      const balance = await this.readBalance(address);
      if (balance === 0n) {
        continue;
      }
      const target = this.pendingTarget(address);
      await this.deps.store.upsertPendingSipaSweep(target);
      await this.deps.store.recordSipaSweepTrigger({
        triggerId: this.balanceTriggerId(address),
        depositAddress: target.depositAddress,
        token: target.token,
        source: 'balance',
        chainId: this.deps.chainId,
        balance,
      });
      observed++;
    }
    return observed;
  }

  private async readBalance(address: Address): Promise<bigint> {
    return (await this.deps.publicClient.readContract({
      address: this.deps.token.toString() as Address,
      abi: OxideTestERC20Abi,
      functionName: 'balanceOf',
      args: [address],
    })) as bigint;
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
        const target = this.pendingTarget(log.args.to!);
        await this.deps.store.upsertPendingSipaSweep(target, { wake: true });
        await this.deps.store.recordSipaSweepTrigger({
          triggerId: `transfer:${this.deps.chainId}:${log.transactionHash}:${log.logIndex}`,
          depositAddress: target.depositAddress,
          token: target.token,
          source: 'transfer',
          chainId: this.deps.chainId,
          block: log.blockNumber,
          txHash: log.transactionHash,
          logIndex: log.logIndex,
        });
        inserted++;
      }
    }
    return inserted;
  }

  private pendingTarget(depositAddress: Address): PendingSipaSweep {
    return {
      depositAddress,
      token: this.deps.token.toString(),
    };
  }

  private balanceTriggerId(depositAddress: Address): string {
    return `balance:${this.deps.chainId}:${this.deps.token.toString().toLowerCase()}:${depositAddress.toLowerCase()}`;
  }

  private cursorKey(): Pick<L1LogCursor, 'source' | 'networkName' | 'address'> {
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
