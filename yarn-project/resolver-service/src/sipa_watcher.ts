import { createLogger } from '@aztec/foundation/log';

import { type Address, type PublicClient, createPublicClient, http, parseAbi } from 'viem';

import type { ResolverConfig } from './config.js';
import type { ResolutionRecord, ResolverStore } from './resolver_store.js';

const ERC20_ABI = parseAbi(['function balanceOf(address account) view returns (uint256)']);

// TODO(benesjan): Instead look for erc20 events here
/** Reads an ERC20 balance. Abstracted so the watcher's state machine is testable without a chain. */
export type BalanceReader = (token: Address, account: Address) => Promise<bigint>;

export type WatcherDeps = {
  config: ResolverConfig;
  store: ResolverStore;
  readBalance: BalanceReader;
  log: ReturnType<typeof createLogger>;
  /** Current L1 head, used to advance the cursor. */
  latestBlock: () => Promise<bigint>;
};

export function viemBalanceReader(publicClient: PublicClient): BalanceReader {
  return (token, account) =>
    publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'balanceOf', args: [account] });
}

/** True once any configured deposit token shows a non-zero balance at the SIPA. */
async function isFunded(record: ResolutionRecord, tokens: Address[], readBalance: BalanceReader): Promise<boolean> {
  for (const token of tokens) {
    if ((await readBalance(token, record.sipaAddress)) > 0n) {
      return true;
    }
  }
  return false;
}

export class SipaWatcher {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly deps: WatcherDeps) {}

  /** Flips every unfunded resolution whose SIPA now holds a deposit token, then advances the cursor. */
  async pollOnce(): Promise<void> {
    const { store, config, readBalance, log } = this.deps;
    for (const record of await store.allResolutions()) {
      if (record.funded) {
        continue;
      }
      if (await isFunded(record, config.depositTokens, readBalance)) {
        await store.putResolution({ ...record, funded: true });
        log.info(`sipa ${record.sipaAddress} funded`);
      }
    }
    await store.setWatchCursor(await this.deps.latestBlock());
  }

  start(): void {
    if (this.timer) {
      return;
    }
    const tick = async () => {
      if (this.running) {
        return;
      }
      this.running = true;
      try {
        await this.pollOnce();
      } catch (err) {
        this.deps.log.error(`watcher poll failed: ${(err as Error).message}`);
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => void tick(), this.deps.config.pollIntervalMs);
    void tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

export function createWatcher(config: ResolverConfig, store: ResolverStore): SipaWatcher {
  const publicClient = createPublicClient({ transport: http(config.l1RpcUrl) });
  return new SipaWatcher({
    config,
    store,
    readBalance: viemBalanceReader(publicClient),
    log: createLogger('oxide:resolver:watcher'),
    latestBlock: () => publicClient.getBlockNumber(),
  });
}
