import type { EthAddress } from '@aztec/aztec.js/addresses';
import type { ViemPublicClient } from '@aztec/ethereum/types';

import { PredicateScreener, type PredicateScreenerConfig } from '@oxide/atlatl-oxide/sanctions/index.js';
import {
  type SanctionsList,
  SanctionsListScreener,
  type SipaScreener,
  scanFundersInRange,
} from '@oxide/watcher-lib/sanctions';

import type { StateStore } from '../state/types.js';

/**
 * Thrown when a SIPA has no `discoveryL1Block` to anchor its funder scan to. The sweep defers: without an anchor
 * there is no bounded range that is guaranteed to contain the funding transfer, and an unbounded scan is not an
 * option.
 */
export class UnscreenableSipaError extends Error {
  constructor(readonly sipa: EthAddress) {
    super(`SIPA ${sipa.toString()} has no recorded discovery block; its funders cannot be screened`);
    this.name = 'UnscreenableSipaError';
  }
}

export interface SipaScreeningOptions {
  sanctionsList: SanctionsList;
  publicClient: ViemPublicClient;
  store: Pick<StateStore, 'getKnownSIPA'>;
  /** Tokens a SIPA may be funded with; a funding transfer of any of them attributes its sender. */
  tokens: EthAddress[];
  /** Blocks scanned below the discovery anchor. Covers funding-to-discovery lag: an L1 transfer, a resolver poll,
   *  L2 proving, and the relayer's own poll. */
  lookbackBlocks: bigint;
  /** Max blocks per `eth_getLogs` call. */
  logScanWindow: bigint;
  /** When set, sweeps to sipa/recovery addresses the Predicate policy declines are also blocked. */
  predicate?: PredicateScreenerConfig;
}

/**
 * The screen a sweep passes before it is submitted: the SDN list against the SIPA, its recovery address, and every
 * address that funded it, plus the Predicate policy where one is configured.
 */
export function createSipaScreener(options: SipaScreeningOptions): SipaScreener {
  const sdnScreener = new SanctionsListScreener(options.sanctionsList, sipa => findFunders(options, sipa));
  if (!options.predicate) {
    return sdnScreener;
  }
  const predicate = new PredicateScreener(options.predicate);
  const isSanctionedByPredicate = async (address: EthAddress) => !(await predicate.isCompliant(address));
  return {
    isSanctioned: async addresses =>
      (await sdnScreener.isSanctioned(addresses)) ||
      (await isSanctionedByPredicate(addresses.sipa)) ||
      (await isSanctionedByPredicate(addresses.recoveryAddress)),
  };
}

/**
 * Reads the funders of one SIPA over a window ending at its discovery block. The window is anchored in the past, so
 * it is the same on the first sweep attempt and on the ten-thousandth: a sweep cannot outlast the screen.
 */
async function findFunders(options: SipaScreeningOptions, sipa: EthAddress): Promise<EthAddress[]> {
  const anchor = (await options.store.getKnownSIPA(sipa))?.discoveryL1Block;
  if (anchor === undefined) {
    throw new UnscreenableSipaError(sipa);
  }
  return await scanFundersInRange({
    client: options.publicClient,
    tokens: options.tokens,
    sipa,
    fromBlock: anchor > options.lookbackBlocks ? anchor - options.lookbackBlocks : 0n,
    toBlock: anchor,
    blocksPerQuery: options.logScanWindow,
    maxBlocks: options.lookbackBlocks + 1n,
  });
}
