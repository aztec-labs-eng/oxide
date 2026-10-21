import { Fr } from '@aztec-labs/aztec.js/fields';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import { notifySipaRecipient } from '@oxide/oxide-client/sipa_event_calls.js';

import type { AppConfig } from '../app_config.js';
import { connectApp } from '../app_live.js';
import type { SponsoredTx } from './probe.js';

/** The cheapest call that the ClaimFPC policy sponsors: a SIPA event from the probe account to itself. */
export async function loadSponsoredTx(config: AppConfig): Promise<SponsoredTx<TxHash>> {
  const app = await connectApp(config);
  return {
    send: () =>
      app.sender.send([
        notifySipaRecipient(app.token, app.address, {
          sharedSecretSalt: Fr.random(),
          resweepable: false,
          intentHash: `0x${'0'.repeat(64)}`,
        }),
      ]),
    mined: app.mined,
  };
}
