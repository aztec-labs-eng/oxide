import type { FeePaymentMethod } from '@aztec/aztec.js/fee';
import type { Fr } from '@aztec/aztec.js/fields';
import { isL1ToL2MessageReady, waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { EmbeddedWallet } from '@aztec/wallets/embedded';

import { driveBlocks } from './drive_l2.js';

/**
 * Wait for one L1→L2 message to become consumable, self-driving filler L2 blocks until it ripens on
 * envs whose profile allows it.
 *
 * A local/idle sequencer builds one L2 block per tx, and a bridged L1→L2 message (TEE registration
 * consume, deposit claim, fee-juice claim) only becomes consumable after the subtree min-delay — a
 * couple of blocks past the block that ingests it. With no other L2 txs flowing the message never
 * ripens and a plain `waitForL1ToL2MessageReady` spins until timeout.
 *
 * The drive is targeted and bounded: it stops the instant THIS `messageKey` is ready (it never drives
 * the chain past the message it is waiting on) and never exceeds `maxBlocks`. That keeps it safe to use
 * inside steps that must not absorb unrelated pending L1→L2 leaves — it only advances far enough to
 * ripen the one message it is asked to wait for, then hands off to `waitForL1ToL2MessageReady` for the
 * final confirmation against the resilient node read path.
 *
 * `selfDrive: false` (the profile's `selfDrivesL2Blocks` on a live network, where other traffic
 * advances the chain and filler txs would burn real fees) skips the drive and just waits. The drive
 * also needs a `paymentMethod` for the filler deploys — with none it degrades to the plain wait.
 */
export async function driveUntilL1ToL2Ready(
  node: AztecNode,
  wallet: EmbeddedWallet,
  paymentMethod: FeePaymentMethod | undefined,
  messageKey: Fr,
  opts: { maxBlocks?: number; timeoutSeconds?: number; selfDrive?: boolean } = {},
): Promise<void> {
  const timeoutSeconds = opts.timeoutSeconds ?? 30 * 60;

  if ((opts.selfDrive ?? true) && paymentMethod) {
    await driveBlocks(node, wallet, paymentMethod, {
      until: () => isL1ToL2MessageReady(node, messageKey),
      maxBlocks: opts.maxBlocks,
      timeoutSeconds,
      label: 'L1→L2 message',
    });
  }

  // Final confirmation through the resilient read path; returns immediately if the loop already
  // ripened the message, so the timeout only bites if block production itself is stuck.
  await waitForL1ToL2MessageReady(node, messageKey, { timeoutSeconds });
}
