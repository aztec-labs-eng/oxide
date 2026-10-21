import type { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import { ProbeSkipped } from './runner.js';

/** Sends calls in one L2 tx through the ClaimFPC `sponsor` entrypoint, and does not wait for it. */
export interface ClaimFpcSender {
  send(calls: ContractFunctionInteraction[]): Promise<TxHash>;
}

/**
 * The ClaimFPC artifact and its sponsored-tx builder are in the wallet repository, which builds with Aztec 5.2.0.
 * There is no build for the Aztec release that this repository pins, so every sponsored probe skips.
 */
export function claimFpcSender(claimFpc: string): Promise<ClaimFpcSender> {
  return Promise.reject(
    new ProbeSkipped(`ClaimFPC ${claimFpc} not configured: no ClaimFPC artifact for this Aztec release`),
  );
}
