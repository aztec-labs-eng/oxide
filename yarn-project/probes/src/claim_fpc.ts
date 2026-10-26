import { ProbeSkipped } from './runner.js';

/**
 * The setup step of each ClaimFPC-sponsored probe. The ClaimFPC artifact is in the wallet repository, which builds with
 * an older Aztec release, so this repository cannot send a sponsored tx. See the README.
 */
export function claimFpcNotConfigured(): Promise<never> {
  return Promise.reject(new ProbeSkipped('ClaimFPC not configured'));
}
