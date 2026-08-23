import type { SanctionsList } from './sanctions_list.js';
import type { FindFunders, SipaAddresses, SipaScreener } from './sipa_screener.js';

export class SanctionsListScreener implements SipaScreener {
  constructor(
    private readonly list: SanctionsList,
    private readonly findFunders: FindFunders,
  ) {}

  async isSanctioned({ sipa, recoveryAddress }: SipaAddresses): Promise<boolean> {
    if (this.list.isListed(sipa) || this.list.isListed(recoveryAddress)) {
      return true;
    }
    return (await this.findFunders(sipa)).some(funder => this.list.isListed(funder));
  }
}
