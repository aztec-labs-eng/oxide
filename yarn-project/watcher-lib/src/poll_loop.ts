import type { Logger } from '@aztec/foundation/log';
import { createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

export interface PollLoopOptions {
  pollIntervalMs: number;
  log?: Logger;
}

/**
 * Starts `fn` running immediately, then again every `pollIntervalMs` after each run completes; runs never overlap. A
 * thrown error is logged and the loop continues. Thin, named entry point over `RunningPromise` so every watcher
 * starts its poll loop the same way.
 */
export function startPollLoop(fn: () => Promise<void>, options: PollLoopOptions): RunningPromise {
  const runner = new RunningPromise(fn, options.log ?? createLogger('watcher-lib:poll-loop'), options.pollIntervalMs);
  runner.start();
  return runner;
}
