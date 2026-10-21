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

export type SponsoredFailure = 'allowance_exhausted' | 'fee_above_cap' | 'proof' | 'node_rejected' | 'other';

const FAILURES: [SponsoredFailure, RegExp][] = [
  ['allowance_exhausted', /allowance exhausted|no active subscription/i],
  ['fee_above_cap', /exceed whitelist max_fee|max_fee/i],
  ['proof', /prov(e|ing|er)|proof/i],
  ['node_rejected', /rejected|dropped|invalid tx|insufficient fee|tx pool|status code 4\d\d/i],
];

/** A bounded reason for a failed sponsored tx, for the log and the alarm runbook. */
export function sponsoredFailure(err: unknown): SponsoredFailure {
  const message = String(err);
  return FAILURES.find(([, pattern]) => pattern.test(message))?.[0] ?? 'other';
}
