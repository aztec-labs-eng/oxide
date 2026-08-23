import type { EthAddress } from '@aztec/foundation/eth-address';

import type { TransferEventStore } from '@oxide/watcher-lib/event-store';
import type { FindFunders } from '@oxide/watcher-lib/sanctions';

export function requireIndexedFunders(transferStore: TransferEventStore, tokens: EthAddress[]): FindFunders {
  return async sipa => {
    const funders = await transferStore.findFunders(tokens, sipa);
    if (funders.length === 0) {
      throw new Error(`transfer index holds no funder for funded SIPA ${sipa}`);
    }
    return funders;
  };
}
