import { unitSalt } from '../lib/unit_salt.js';

/** A stable public Aztec salt for the L2 token of one bridge in one environment. */
export function deriveL2TokenSalt(environment: string, bridgeId: string): string {
  return unitSalt('l2-token', environment, 'bridge', bridgeId);
}
