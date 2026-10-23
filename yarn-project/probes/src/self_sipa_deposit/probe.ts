import type { Probe } from '../runner.js';

/** A fresh self-SIPA of the probe account, wired to L1 and to the label's L2. */
export interface SelfSipa<Tx> {
  /** Sends the funding amount of the fee token to the SIPA. Returns the L1 block of the transfer. */
  fund(): Promise<bigint>;
  /** Sends the SIPA event and the sweep broadcast in one ClaimFPC-sponsored L2 tx. */
  broadcast(): Promise<Tx>;
  mined(tx: Tx): Promise<void>;
  /** Waits for a `Sweep` of the SIPA from `fromBlock` on. Rejects after the sweep timeout. */
  swept(fromBlock: bigint): Promise<void>;
}

/** Does what the wallet does for a user's own deposit address, and waits for a relayer to sweep it. */
export function selfSipaDepositProbe<Tx>(load: () => Promise<SelfSipa<Tx>>): Probe {
  return {
    name: 'self_sipa_deposit',
    async run(step) {
      const sipa = await step('setup', load);
      const fromBlock = await step('fund', () => sipa.fund());
      const tx = await step('broadcast', () => sipa.broadcast());
      await step('broadcast_mined', () => sipa.mined(tx));
      await step('swept', () => sipa.swept(fromBlock));
    },
  };
}

/** Calls `check` every `intervalMs` until it returns true. Rejects with `message` after `timeoutMs`. */
export async function pollUntil(
  check: () => Promise<boolean>,
  opts: { timeoutMs: number; intervalMs: number; message: string; now?: () => number },
): Promise<void> {
  const now = opts.now ?? Date.now;
  const deadline = now() + opts.timeoutMs;
  while (!(await check())) {
    if (now() >= deadline) {
      throw new Error(opts.message);
    }
    await new Promise(resolve => setTimeout(resolve, opts.intervalMs));
  }
}

/** The SIPA funding: the sweep tip and the beneficiary fee of the forwarding-table row, plus the amount to bridge. */
export function sipaFundingAmount(row: { sweepTip: bigint; beneficiaryFee: bigint }, bridgedAmount: bigint): bigint {
  if (bridgedAmount <= 0n) {
    throw new Error('The bridged amount must be positive');
  }
  return row.sweepTip + row.beneficiaryFee + bridgedAmount;
}
