import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import type { SanctionsList } from './sanctions_list.js';
import { SanctionsListScreener } from './sanctions_list_screener.js';

const SIPA = EthAddress.random();
const RECOVERY = EthAddress.random();
const CLEAN_FUNDER = EthAddress.random();
const LISTED = EthAddress.random();

const listOf = (...listed: EthAddress[]): SanctionsList => ({
  isListed: address => listed.some(l => l.equals(address)),
});

describe('SanctionsListScreener', () => {
  it('passes a SIPA whose funders and recovery address are all clean', async () => {
    const screener = new SanctionsListScreener(listOf(LISTED), () => Promise.resolve([CLEAN_FUNDER]));
    expect(await screener.isSanctioned({ sipa: SIPA, recoveryAddress: RECOVERY })).toBe(false);
  });

  it('flags a SIPA with a listed funder', async () => {
    const screener = new SanctionsListScreener(listOf(LISTED), () => Promise.resolve([CLEAN_FUNDER, LISTED]));
    expect(await screener.isSanctioned({ sipa: SIPA, recoveryAddress: RECOVERY })).toBe(true);
  });

  it('flags a listed SIPA without looking up funders', async () => {
    let lookedUpFunders = false;
    const screener = new SanctionsListScreener(listOf(SIPA), () => {
      lookedUpFunders = true;
      return Promise.resolve([]);
    });
    expect(await screener.isSanctioned({ sipa: SIPA, recoveryAddress: RECOVERY })).toBe(true);
    expect(lookedUpFunders).toBe(false);
  });

  it('flags a SIPA with a listed recovery address', async () => {
    const screener = new SanctionsListScreener(listOf(LISTED), () => Promise.resolve([]));
    expect(await screener.isSanctioned({ sipa: SIPA, recoveryAddress: LISTED })).toBe(true);
  });

  it('propagates a funder lookup failure instead of passing', async () => {
    const screener = new SanctionsListScreener(listOf(LISTED), () => Promise.reject(new Error('rpc down')));
    await expect(screener.isSanctioned({ sipa: SIPA, recoveryAddress: RECOVERY })).rejects.toThrow('rpc down');
  });
});
