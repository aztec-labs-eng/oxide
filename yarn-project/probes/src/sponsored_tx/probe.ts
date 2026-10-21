import { createLogger } from '@aztec-labs/foundation/log';

import { sponsoredFailure } from '../claim_fpc.js';
import type { Probe } from '../runner.js';

/** One cheap ClaimFPC-sponsored L2 tx of the probe account. */
export interface SponsoredTx<Tx> {
  send(): Promise<Tx>;
  mined(tx: Tx): Promise<void>;
}

const log = createLogger('oxide:probes:sponsored_tx');

/** Sends one sponsored tx and waits for it. A failure logs one bounded reason. */
export function sponsoredTxProbe<Tx>(load: () => Promise<SponsoredTx<Tx>>): Probe {
  return {
    name: 'sponsored_tx',
    async run(step) {
      const sponsored = await step('setup', load);
      try {
        const tx = await step('send', () => sponsored.send());
        await step('mined', () => sponsored.mined(tx));
      } catch (err) {
        const reason = sponsoredFailure(err);
        log.error(`Sponsored tx failed: reason=${reason}`, { reason });
        throw new Error(`${reason}: ${String(err)}`);
      }
    },
  };
}
