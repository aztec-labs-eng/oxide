// The FPC funding bounty racer: periodically checks `FPCFunder.getBounty()` profitability and submits the
// swap+deposit when it wins. Workalike of `DepositRelayer` (RunningPromise poll loop, config-injected deps).
import { type Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { FpcFundingSubmitter, type FpcFundingSubmitterConfig } from './submitter.js';

export const DEFAULT_FPC_FUNDING_POLL_INTERVAL_MS = 30_000;

export interface FpcFundingRelayerConfig extends FpcFundingSubmitterConfig {
  pollIntervalMs?: number;
}

export class FPCFundingRelayer {
  private readonly runningPromise: RunningPromise;

  private constructor(
    private readonly submitter: FpcFundingSubmitter,
    private readonly log: Logger,
    pollIntervalMs: number,
  ) {
    this.runningPromise = new RunningPromise(() => this.runOnce(), this.log, pollIntervalMs);
  }

  static create(config: FpcFundingRelayerConfig): FPCFundingRelayer {
    const log = config.logger ?? createLogger('oxide-relayer:fpc-funding-relayer');
    const submitter = new FpcFundingSubmitter({ ...config, logger: log });
    return new FPCFundingRelayer(submitter, log, config.pollIntervalMs ?? DEFAULT_FPC_FUNDING_POLL_INTERVAL_MS);
  }

  start(): void {
    this.runningPromise.start();
    this.log.info('FPC funding relayer is running');
  }

  async stop(): Promise<void> {
    await this.runningPromise.stop();
  }

  private async runOnce(): Promise<void> {
    try {
      await this.submitter.runOnce();
    } catch (err) {
      // One failed tick must not kill the loop; the next poll retries from scratch.
      this.log.error(`fpc funding tick failed: ${err}`);
    }
  }
}
