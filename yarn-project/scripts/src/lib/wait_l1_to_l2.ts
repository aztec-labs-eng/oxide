import { NO_FROM } from '@aztec/aztec.js/account';
import type { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import { isL1ToL2MessageReady, waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { EmbeddedWallet } from '@aztec/wallets/embedded';

/**
 * Wait for one L1→L2 message to become consumable on a local rollup, self-driving filler L2 blocks
 * until it ripens.
 *
 * The local sequencer builds one L2 block per tx, and a bridged L1→L2 message (TEE registration
 * consume, deposit claim, fee-juice claim) only becomes consumable after the subtree min-delay — a
 * couple of blocks past the block that ingests it. With no other L2 txs flowing the message never
 * ripens and a plain `waitForL1ToL2MessageReady` spins until timeout. Deploying throwaway sponsored
 * Schnorr accounts forces the sequencer to build those blocks.
 *
 * The drive is targeted and bounded: it stops the instant THIS `messageKey` is ready (it never drives
 * the chain past the message it is waiting on) and never exceeds `maxBlocks`. That keeps it safe to use
 * inside steps that must not absorb unrelated pending L1→L2 leaves — it only advances far enough to
 * ripen the one message it is asked to wait for, then hands off to `waitForL1ToL2MessageReady` for the
 * final confirmation against the resilient node read path.
 */
export async function driveUntilL1ToL2Ready(
  node: AztecNode,
  wallet: EmbeddedWallet,
  paymentMethod: SponsoredFeePaymentMethod,
  messageKey: Fr,
  opts: { maxBlocks?: number; timeoutSeconds?: number } = {},
): Promise<void> {
  const maxBlocks = opts.maxBlocks ?? 24;
  const timeoutSeconds = opts.timeoutSeconds ?? 30 * 60;

  for (let i = 0; i < maxBlocks; i++) {
    if (await isL1ToL2MessageReady(node, messageKey)) {
      break;
    }
    const filler = await wallet.createSchnorrAccount(Fr.random(), Fr.random());
    const fillerDeploy = await filler.getDeployMethod();
    const { receipt } = await fillerDeploy.send({ from: NO_FROM, fee: { paymentMethod } });
    console.log(
      `  drove filler L2 block ${receipt.blockNumber} (ready=${await isL1ToL2MessageReady(node, messageKey)})`,
    );
  }

  // Final confirmation through the resilient read path; returns immediately if the loop already
  // ripened the message, so the timeout only bites if block production itself is stuck.
  await waitForL1ToL2MessageReady(node, messageKey, { timeoutSeconds });
}
