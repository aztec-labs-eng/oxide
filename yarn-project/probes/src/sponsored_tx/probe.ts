import type { Probe } from '../runner.js';

/** One cheap ClaimFPC-sponsored L2 tx of the probe account. */
export interface SponsoredTx<Tx> {
  send(): Promise<Tx>;
  mined(tx: Tx): Promise<void>;
}

/** Sends one sponsored tx and waits for it. */
export function sponsoredTxProbe<Tx>(load: () => Promise<SponsoredTx<Tx>>): Probe {
  return {
    name: 'sponsored_tx',
    async run(step) {
      const sponsored = await step('setup', load);
      const tx = await step('send', () => sponsored.send());
      await step('mined', () => sponsored.mined(tx));
    },
  };
}
