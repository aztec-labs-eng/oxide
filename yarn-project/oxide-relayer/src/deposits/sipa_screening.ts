import type { EthAddress } from '@aztec/aztec.js/addresses';
import type { ViemPublicClient } from '@aztec/ethereum/types';

import { PredicateScreener, type PredicateScreenerConfig } from '@oxide/atlatl-oxide/sanctions/index.js';
import { DEFAULT_MAX_REORG_DEPTH } from '@oxide/watcher-lib/cursor';
import {
  type SanctionsList,
  SanctionsListScreener,
  type SipaScreener,
  scanFundersInRange,
} from '@oxide/watcher-lib/sanctions';

import type { StateStore } from '../state/types.js';

/** Blocks held below the tip before a screened range is recorded, so a reorg cannot strand a transfer above it. */
const REORG_HOLDBACK = DEFAULT_MAX_REORG_DEPTH;

/**
 * Thrown when the screen cannot account for the balance a sweep would move. The sweep defers rather than
 * proceeding on an unscreened funder: either the SIPA has no `discoveryL1Block` to anchor the scan to, or the scan
 * found no funder at all for a SIPA that holds tokens, which means the funding transfer is older than the
 * anchored start of the window.
 */
export class UnscreenableSipaError extends Error {
  constructor(
    readonly sipa: EthAddress,
    reason: string,
  ) {
    super(`SIPA ${sipa.toString()} cannot have its funders screened: ${reason}`);
    this.name = 'UnscreenableSipaError';
  }
}

export interface SipaScreeningOptions {
  sanctionsList: SanctionsList;
  publicClient: ViemPublicClient;
  store: Pick<StateStore, 'getKnownSIPA' | 'markSIPAScreenedThrough' | 'recordSIPAFunders' | 'listSIPAFunders'>;
  /** Tokens a SIPA may be funded with; a funding transfer of any of them attributes its sender. */
  tokens: EthAddress[];
  /** Blocks scanned below the discovery anchor. Funding older than this is not seen, so the sweep defers. */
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
 * Every address known to have funded one SIPA, after reading any L1 blocks not read before. The first screen starts
 * `lookbackBlocks` below the discovery block; later screens read only from the recorded cursor, so the cost of a
 * re-screen is the blocks since the last one rather than the SIPA's whole history. The end follows the tip, so a
 * deposit that arrives after discovery is still attributed to its sender.
 *
 * The whole set is returned every time, not the addresses just read, so a screen applies the current sanctions list
 * to every funder. An address listed after its transfer was read is still caught.
 *
 * A SIPA that holds tokens and has no funder at all defers: its funding is older than the anchored start, so no
 * gate saw the sender, and a sweep would move tokens nobody screened.
 *
 * A range is read once. An L1 provider that answers a range with an empty result it should have filled leaves that
 * funder unrecorded for good, the same trust the deposit cursor and the resolver's transfer index place in a range
 * they have read.
 */
async function findFunders(options: SipaScreeningOptions, sipa: EthAddress): Promise<EthAddress[]> {
  const known = await options.store.getKnownSIPA(sipa);
  const anchor = known?.discoveryL1Block;
  if (anchor === undefined) {
    throw new UnscreenableSipaError(sipa, 'no discovery block is recorded for it');
  }
  const windowStart = anchor > options.lookbackBlocks ? anchor - options.lookbackBlocks : 0n;
  const cursor = known?.screenedThroughL1Block;
  const fromBlock = cursor === undefined ? windowStart : cursor + 1n;
  const toBlock = await options.publicClient.getBlockNumber();

  if (toBlock >= fromBlock) {
    const scanned = await scanFundersInRange({
      client: options.publicClient,
      tokens: options.tokens,
      sipa,
      fromBlock,
      toBlock,
      blocksPerQuery: options.logScanWindow,
      maxBlocks: toBlock - fromBlock + 1n,
    });
    // Recorded before the cursor moves: a crash between the two re-reads the range instead of skipping it.
    await options.store.recordSIPAFunders(sipa, scanned);
    await options.store.markSIPAScreenedThrough(sipa, toBlock > REORG_HOLDBACK ? toBlock - REORG_HOLDBACK : 0n);
  }

  const funders = await options.store.listSIPAFunders(sipa);
  if (funders.length === 0) {
    throw new UnscreenableSipaError(sipa, `no funder was found at or after block ${windowStart}`);
  }
  return funders;
}
