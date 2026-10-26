import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { TransferEventStore } from '@oxide/watcher-lib/event-store';
import { type FindFunders, UnscreenableSipaError } from '@oxide/watcher-lib/sanctions';

/**
 * A `FindFunders` lookup over the local transfer index. A resolution only reaches FUNDED because the index saw a
 * transfer into it, so an index with no funder for it is missing evidence, not proof of a clean SIPA: the lookup
 * throws `UnscreenableSipaError` and the screen refuses.
 */
export function requireIndexedFunders(transferStore: TransferEventStore, tokens: EthAddress[]): FindFunders {
  return async sipa => {
    const funders = await transferStore.findFunders(tokens, sipa);
    if (funders.length === 0) {
      throw new UnscreenableSipaError(sipa, 'the transfer index holds no funder for it');
    }
    return funders;
  };
}
