import type { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { EmbeddedWallet } from '@aztec/wallets/embedded';

import type { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import { driveUntilL2Tip } from './wait_l2_tip.js';

/**
 * Wait until the frozen portal's freeze-archive witness-reference block is on the node, self-driving filler L2
 * blocks on a local rollup until it is.
 *
 * Every frozen-path refund (`refundFrozenNotes`, `refundFrozenDeposit`, `refundUnprocessedDeposit`, and the
 * frozen `refundWithdrawal`) resolves the freeze archive via `resolveArchive`, which needs the block *after*
 * the freeze checkpoint's end block: the witness-reference block whose `lastArchive` equals the freeze archive
 * root. The freeze checkpoint's end block (the block whose archive IS the freeze root) is produced before the
 * freeze and always present, but the witness-reference block sits one beyond the freeze and may not exist yet
 * when a drain refund runs moments after the freeze. On a local rollup the sequencer builds one L2 block per
 * tx, so a refund racing ahead of the background filler finds the tip still at the freeze checkpoint end and
 * `resolveArchive` throws "No L2 block N available yet".
 *
 * Resolves the freeze archive root, looks up its checkpoint-end block, and drives the tip to that block + 2
 * (the witness-reference block plus one block of margin). A background filler advancing the chain in parallel
 * only makes this return sooner.
 */
export async function driveUntilFreezeWitnessBlock(
  portal: OxidePortalContract,
  node: AztecNode,
  wallet: EmbeddedWallet,
  paymentMethod: SponsoredFeePaymentMethod,
): Promise<void> {
  const freezeArchiveRoot = await portal.getFreezeArchive();
  const checkpointEndBlock = await node.getBlock({ archive: freezeArchiveRoot });
  if (!checkpointEndBlock) {
    throw new Error(`No L2 block found whose archive matches the freeze archive ${freezeArchiveRoot}.`);
  }
  await driveUntilL2Tip(node, wallet, paymentMethod, checkpointEndBlock.number + 2);
}
