import { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { TransferEventStore } from '@oxide/watcher-lib/event-store';
import { UnscreenableSipaError } from '@oxide/watcher-lib/sanctions';

import { describe, expect, it } from '@jest/globals';

import { requireIndexedFunders } from './require_indexed_funders.js';

const TOKEN = EthAddress.random();
const SIPA = EthAddress.random();
const FUNDER = EthAddress.random();

const transferStore = (funders: EthAddress[]) =>
  ({ findFunders: () => Promise.resolve(funders) }) as unknown as TransferEventStore;

describe('requireIndexedFunders', () => {
  it('reads the funders the transfer index holds for the SIPA', async () => {
    await expect(requireIndexedFunders(transferStore([FUNDER]), [TOKEN])(SIPA)).resolves.toEqual([FUNDER]);
  });

  it('refuses an empty index instead of reporting that nothing sanctioned funded the SIPA', async () => {
    const lookup = requireIndexedFunders(transferStore([]), [TOKEN])(SIPA);
    await expect(lookup).rejects.toThrow(UnscreenableSipaError);
    await expect(lookup).rejects.toThrow(`SIPA ${SIPA} cannot have its funders screened`);
  });
});
