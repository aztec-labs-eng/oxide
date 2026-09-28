import { createHash } from 'node:crypto';
import { Fr } from '@aztec/aztec.js/fields';

/** A stable public Aztec salt for the L2 token of one bridge. */
export function deriveL2TokenSalt(bridgeId: string): string {
  if (!/^brg-[a-z0-9-]+$/.test(bridgeId)) throw new Error('Invalid bridge ID for L2 token salt');
  const digest = createHash('sha256').update(`oxide:l2-token:salt:v1:${bridgeId}`, 'utf8').digest();
  return Fr.fromBufferReduce(digest).toString();
}
