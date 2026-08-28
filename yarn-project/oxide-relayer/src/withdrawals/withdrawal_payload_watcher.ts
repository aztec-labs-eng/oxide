import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { l2NetworkName } from '../deposits/l1_utils.js';
import type { StateStore } from '../state/types.js';
import { WithdrawalPayloadSyncer } from './withdrawal_payload_syncer.js';

export const DEFAULT_WITHDRAWAL_PAYLOAD_POLL_INTERVAL_MS = 10_000;

export interface WithdrawalPayloadWatcherConfig {
  node: AztecNode;
  store: StateStore;
  sipaBroadcaster: AztecAddress;
  rollupVersion: bigint;
  pollIntervalMs?: number;
  logger?: Logger;
}

/** Polls SIPABroadcaster and saves future withdrawal payload candidates. */
export class WithdrawalPayloadWatcher {
  private readonly runningPromise: RunningPromise;

  private constructor(
    private readonly syncer: WithdrawalPayloadSyncer,
    private readonly log: Logger,
    pollIntervalMs: number,
  ) {
    this.runningPromise = new RunningPromise(() => this.runOnce(), this.log, pollIntervalMs);
  }

  static create(config: WithdrawalPayloadWatcherConfig): WithdrawalPayloadWatcher {
    const log = config.logger ?? createLogger('oxide-relayer:withdrawal-payload-watcher');
    const syncer = new WithdrawalPayloadSyncer({
      node: config.node,
      store: config.store,
      sipaBroadcaster: config.sipaBroadcaster,
      networkName: l2NetworkName(config.rollupVersion),
      logger: log.createChild('withdrawal-payload-syncer'),
    });
    const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_WITHDRAWAL_PAYLOAD_POLL_INTERVAL_MS;
    return new WithdrawalPayloadWatcher(syncer, log, pollIntervalMs);
  }

  start(): void {
    if (!this.runningPromise.isRunning()) {
      this.log.info('Starting withdrawal payload watcher');
      this.runningPromise.start();
    }
  }

  async stop(): Promise<void> {
    if (this.runningPromise.isRunning()) {
      this.log.verbose('Stopping withdrawal payload watcher');
      await this.runningPromise.stop();
      this.log.info('Stopped withdrawal payload watcher');
    }
  }

  isRunning(): boolean {
    return this.runningPromise.isRunning();
  }

  async runOnce(): Promise<void> {
    await this.syncer.runOnce();
  }
}
