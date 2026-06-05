import { NO_FROM } from '@aztec/aztec.js/account';
import type { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { EmbeddedWallet } from '@aztec/wallets/embedded';

/**
 * Wait for the L2 tip to reach `targetBlock`, self-driving filler L2 blocks on a local rollup until it
 * does.
 *
 * Resolving the archive for a withdraw burn needs the block *after* the burn's checkpoint-end block: the
 * witness-reference block whose `lastArchive` equals the archive root. On a local rollup the sequencer
 * builds one L2 block per tx, so when finalization runs moments after the burn the tip can still sit at
 * the burn block and the witness-reference block does not exist yet. Deploying throwaway sponsored
 * Schnorr accounts forces the sequencer to build the missing blocks.
 *
 * The drive is targeted and bounded: it stops the instant the tip reaches `targetBlock` and never exceeds
 * `maxBlocks`. Callers pass `burnBlock + 2` so the witness-reference block (`burnBlock + 1`) is present
 * with one block of margin. A background filler (`_drive_l2.mjs`) advancing the chain in parallel only
 * makes this return sooner; the timeout bites only if block production is genuinely stuck.
 */
export async function driveUntilL2Tip(
  node: AztecNode,
  wallet: EmbeddedWallet,
  paymentMethod: SponsoredFeePaymentMethod,
  targetBlock: number,
  opts: { maxBlocks?: number; timeoutSeconds?: number } = {},
): Promise<void> {
  const maxBlocks = opts.maxBlocks ?? 24;
  const timeoutSeconds = opts.timeoutSeconds ?? 30 * 60;
  const deadline = Date.now() + timeoutSeconds * 1000;

  for (let i = 0; i < maxBlocks; i++) {
    const tip = await node.getBlockNumber();
    if (tip >= targetBlock) {
      return;
    }
    if (Date.now() > deadline) {
      break;
    }
    const filler = await wallet.createSchnorrAccount(Fr.random(), Fr.random());
    const fillerDeploy = await filler.getDeployMethod();
    const { receipt } = await fillerDeploy.send({ from: NO_FROM, fee: { paymentMethod } });
    console.log(`  drove filler L2 block ${receipt.blockNumber} (tip target ${targetBlock})`);
  }

  const tip = await node.getBlockNumber();
  if (tip < targetBlock) {
    throw new Error(
      `L2 tip is ${tip} but block ${targetBlock} is required before resolving the withdraw archive; ` +
        `block production did not reach it within ${maxBlocks} driven blocks / ${timeoutSeconds}s.`,
    );
  }
}
