import type { FeePaymentMethod } from '@aztec/aztec.js/fee';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { EmbeddedWallet } from '@aztec/wallets/embedded';

import { driveBlocks } from './drive_l2.js';

/**
 * Wait for the L2 tip to reach `targetBlock`, self-driving filler L2 blocks on a local rollup until it
 * does.
 *
 * Resolving the archive for a withdraw burn needs the block *after* the burn's checkpoint-end block: the
 * witness-reference block whose `lastArchive` equals the archive root. On a local rollup the sequencer
 * builds one L2 block per tx, so when finalization runs moments after the burn the tip can still sit at
 * the burn block and the witness-reference block does not exist yet. Driving throwaway sponsored Schnorr
 * accounts forces the sequencer to build the missing blocks.
 *
 * The drive is targeted and bounded: it stops the instant the tip reaches `targetBlock` and never exceeds
 * `maxBlocks`. Callers pass `burnBlock + 2` so the witness-reference block (`burnBlock + 1`) is present
 * with one block of margin. A background filler (`_drive_l2.mjs`) advancing the chain in parallel only
 * makes this return sooner; the error below fires only if block production is genuinely stuck.
 */
export async function driveUntilL2Tip(
  node: AztecNode,
  wallet: EmbeddedWallet,
  paymentMethod: FeePaymentMethod | undefined,
  targetBlock: number,
  opts: { maxBlocks?: number; timeoutSeconds?: number } = {},
): Promise<void> {
  const maxBlocks = opts.maxBlocks ?? 24;
  const timeoutSeconds = opts.timeoutSeconds ?? 30 * 60;

  if (!paymentMethod) {
    // Filler deploys need a fee payer; without one this waiter cannot advance the chain itself.
    if ((await node.getBlockNumber()) >= targetBlock) {
      return;
    }
    throw new Error(
      `L2 tip is behind block ${targetBlock} and no fee payment method is available to self-drive filler ` +
        'blocks (fee-juice envs do not self-drive). Wait for the live network to advance and re-run.',
    );
  }
  await driveBlocks(node, wallet, paymentMethod, {
    until: async () => (await node.getBlockNumber()) >= targetBlock,
    maxBlocks,
    timeoutSeconds,
    label: `tip target ${targetBlock}`,
  });

  const tip = await node.getBlockNumber();
  if (tip < targetBlock) {
    throw new Error(
      `L2 tip is ${tip} but block ${targetBlock} is required before resolving the withdraw archive; ` +
        `block production did not reach it within ${maxBlocks} driven blocks / ${timeoutSeconds}s.`,
    );
  }
}
