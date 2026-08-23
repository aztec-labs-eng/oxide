import type { SipaAddresses, SipaScreener } from './sipa_screener.js';

/**
 * Runs its screeners in order and stops at the first match, so cheap checks belong first: a local list lookup
 * before a network call, a network call before a multi-request chain scan.
 */
export class CompositeSipaScreener implements SipaScreener {
  constructor(private readonly screeners: SipaScreener[]) {}

  async isSanctioned(addresses: SipaAddresses): Promise<boolean> {
    for (const screener of this.screeners) {
      if (await screener.isSanctioned(addresses)) {
        return true;
      }
    }
    return false;
  }
}
