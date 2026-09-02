import { BackendType, Barretenberg } from '@aztec/bb.js';

export type WarmProverOptions = {
  /** Proving thread count; absent → the bb default (min(16, cores)). The singleton is first-caller-wins on this, so
   * boot MUST pass the configured value before any other caller initializes the singleton. */
  threads?: number;
  logger?: (msg: string) => void;
};

/**
 * Initializes the Barretenberg singleton pinned to the native backend, ahead of the first proof request. Pinning the
 * backend turns a missing `bb` binary into a loud startup failure instead of a silent (and ~2x slower) WASM
 * fallback. Callers that skip this (e.g. tests) still get the same fail-loud behavior from `generateResolutionProof`,
 * just without the boot-time head start.
 */
export async function warmProver(options: WarmProverOptions = {}): Promise<void> {
  await Barretenberg.initSingleton({
    threads: options.threads,
    logger: options.logger,
    backend: BackendType.NativeUnixSocket,
  });
  const threadDescription = options.threads !== undefined ? String(options.threads) : 'default';
  options.logger?.(
    `resolver-proof: warmed native prover (backend=${BackendType.NativeUnixSocket}, threads=${threadDescription})`,
  );
}
