import type { SanctionsList } from './sanctions_list.js';
import type { SipaAddresses, SipaScreener } from './sipa_screener.js';

/** The addresses a SIPA is known by before any chain read: the SIPA itself and its recovery address. */
export class SipaAddressScreener implements SipaScreener {
  constructor(private readonly list: SanctionsList) {}

  isSanctioned({ sipa, recoveryAddress }: SipaAddresses): Promise<boolean> {
    return Promise.resolve(this.list.isListed(sipa) || this.list.isListed(recoveryAddress));
  }
}
