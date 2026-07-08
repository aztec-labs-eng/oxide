import { NO_FROM } from '@aztec/aztec.js/account';
import type { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { GasFees } from '@aztec/stdlib/gas';
import type { EmbeddedWallet } from '@aztec/wallets/embedded';

export interface DriveBlocksOptions {
  /** Stop as soon as this resolves true. Checked before each block, so a chain that is already ready
   *  drives nothing and the chain is never advanced past what the caller waits on. */
  until?: () => Promise<boolean>;
  /** Stop after driving this many blocks (a fixed-count drive when no `until` is given). */
  count?: number;
  /** Hard upper bound on blocks driven, whatever `until`/`count` say. */
  maxBlocks?: number;
  /** Wall-clock budget; driving stops once it elapses. */
  timeoutSeconds?: number;
  /** Annotates the per-block progress log so callers waiting on different things are distinguishable. */
  label?: string;
  /** Cap each filler deploy's maxFeesPerGas so it clears an elevated early-life base fee on a fresh
   *  local rollup. Omit to let the wallet predict fees. */
  maxFeesPerGas?: GasFees;
}

/**
 * Drive filler L2 blocks on a local rollup by deploying throwaway sponsored Schnorr accounts, stopping
 * on `until()` / `count` or when a bound (`maxBlocks`, `timeoutSeconds`) is hit. Returns the number of
 * blocks driven.
 *
 * The local sequencer builds one L2 block per tx, so bridged L1→L2 messages (fee-juice claim, TEE
 * registration consume, deposit claim) and tip-dependent reads (the withdraw witness-reference block)
 * never advance while no L2 txs flow. Each throwaway account deploy forces the sequencer to build one
 * block. This is the single low-level primitive the targeted waiters (`driveUntilL1ToL2Ready`,
 * `driveUntilL2Tip`) build on, so they share one set of defaults instead of drifting.
 */
export async function driveBlocks(
  node: AztecNode,
  wallet: EmbeddedWallet,
  paymentMethod: SponsoredFeePaymentMethod,
  opts: DriveBlocksOptions = {},
): Promise<number> {
  const maxBlocks = opts.maxBlocks ?? 24;
  const timeoutSeconds = opts.timeoutSeconds ?? 30 * 60;
  const deadline = Date.now() + timeoutSeconds * 1000;
  const suffix = opts.label ? ` (${opts.label})` : '';

  let driven = 0;
  while (driven < maxBlocks) {
    if (opts.until && (await opts.until())) {
      break;
    }
    if (opts.count !== undefined && driven >= opts.count) {
      break;
    }
    if (Date.now() > deadline) {
      break;
    }
    const filler = await wallet.createSchnorrAccount(Fr.random(), Fr.random(), GrumpkinScalar.random());
    const fillerDeploy = await filler.getDeployMethod();
    const fee = opts.maxFeesPerGas
      ? { paymentMethod, gasSettings: { maxFeesPerGas: opts.maxFeesPerGas } }
      : { paymentMethod };
    const { receipt } = await fillerDeploy.send({ from: NO_FROM, fee });
    driven++;
    console.log(`  drove filler L2 block ${receipt.blockNumber}${suffix}`);
  }
  return driven;
}
