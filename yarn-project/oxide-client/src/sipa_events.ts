import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { PrivateEventFilter, Wallet } from '@aztec/aztec.js/wallet';
import { EthAddress } from '@aztec/foundation/eth-address';

import { getSipaSweeps, predictSIPA } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import type { Address, Hex, PublicClient } from 'viem';

import { type SipaEvent, type SipaNotifier, readSipaEvents } from './sipa_event_calls.js';

export { notifySipaRecipient, type SipaEvent } from './sipa_event_calls.js';

// Compile-time check: the generated bindings satisfy the structural type of `sipa_event_calls.ts`.
// A contract or codegen change that breaks it fails this build.
type Satisfies<T extends U, U> = T;
type _BindingsSatisfyStructuralTypes = Satisfies<OxideTokenContract, SipaNotifier>;

/** Read SIPA events after contract sync. Register the sender with the wallet before calling this function. */
export async function fetchSipaEvents(
  wallet: Pick<Wallet, 'getPrivateEvents'>,
  token: AztecAddress,
  recipient: AztecAddress,
  filter: Pick<PrivateEventFilter, 'fromBlock' | 'toBlock' | 'txHash'> = {},
): Promise<SipaEvent[]> {
  return await readSipaEvents(wallet, OxideTokenContract.events.SIPA, token, recipient, filter);
}

/** A sweep of a SIPA that a notification identifies. `index` is the L1->L2 inbox leaf; `amount` is the L2 amount. */
export interface NotifiedSipaSweep {
  event: SipaEvent;
  sipa: Address;
  index: bigint;
  amount: bigint;
}

/**
 * Find the sweeps of the SIPAs that the notifications identify. Each notification gives the intent hash and the salt.
 * The SIPA address comes from them, the implementation, the owner, and the rollup version. A notification with a
 * salt or an intent hash that no swept SIPA has finds nothing. Repeated notifications of one SIPA return each sweep
 * once. Claim each sweep with `store_deposit(index, amount, recipient, event.sharedSecretSalt)`.
 */
export async function findNotifiedSipaSweeps(
  publicClient: PublicClient,
  events: SipaEvent[],
  opts: { sipaFactory: Address; implementation: Address; owner: Address; rollupVersion: bigint; fromBlock?: bigint },
): Promise<NotifiedSipaSweep[]> {
  const owner = EthAddress.fromString(opts.owner);
  const found = await Promise.all(
    events.map(async event => {
      const sipa = await predictSIPA(
        publicClient,
        opts.sipaFactory,
        opts.implementation,
        event.intentHash,
        deriveRecoveryCommitment(event.sharedSecretSalt, owner).toString() as Hex,
        opts.rollupVersion,
        event.resweepable,
      );
      const sweeps = await getSipaSweeps(publicClient, sipa, opts.fromBlock);
      return sweeps.map(({ index, amount }) => ({ event, sipa, index, amount }));
    }),
  );
  const unique = new Map<string, NotifiedSipaSweep>();
  for (const sweep of found.flat()) {
    const key = `${sweep.sipa}:${sweep.index}`;
    if (!unique.has(key)) {
      unique.set(key, sweep);
    }
  }
  return [...unique.values()];
}
