import { EthAddress } from '@aztec/aztec.js/addresses';

import { PredicateScreener, type PredicateScreenerConfig } from '@oxide/atlatl-oxide/sanctions/index.js';
import { addressKey } from '@oxide/watcher-lib/address-key';
import type { SanctionsList } from '@oxide/watcher-lib/sanctions';

import { type Hex, type Log, toEventSelector } from 'viem';

import type { PendingL1Operation } from '../state/types.js';

/**
 * Indexed parties of the value-moving events the simulation exposes. `Transfer` covers ERC-20, ERC-721, and the
 * ETH moves that `eth_simulateV1` synthesizes from the ETH pseudo-token when `traceTransfers` is on.
 * `TransferSingle` and `TransferBatch` cover ERC-1155.
 */
const TRANSFER_EVENTS: ReadonlyArray<{ selector: Hex; topicCount: number; partyTopics: number[] }> = [
  { selector: toEventSelector('Transfer(address,address,uint256)'), topicCount: 3, partyTopics: [1, 2] },
  {
    selector: toEventSelector('TransferSingle(address,address,address,uint256,uint256)'),
    topicCount: 4,
    partyTopics: [1, 2, 3],
  },
  {
    selector: toEventSelector('TransferBatch(address,address,address,uint256[],uint256[])'),
    topicCount: 4,
    partyTopics: [1, 2, 3],
  },
];

/**
 * Every address the relayer can see one operation touch: the broadcast `target` and `payoutToken`, every contract
 * that emits a log in the simulated execution, and every party of a `Transfer`-family log. Deduplicated, in order of
 * first sight.
 *
 * An ERC-721 `Transfer` indexes its token id as a fourth topic, so a `Transfer` with three or four topics both count;
 * any other topic count does not match the event and only the emitter is collected.
 */
export function collectScreenedAddresses(operation: PendingL1Operation, logs: readonly Log[]): EthAddress[] {
  const seen = new Map<string, EthAddress>();
  const add = (address: EthAddress) => {
    const key = addressKey(address);
    if (!seen.has(key)) {
      seen.set(key, address);
    }
  };
  add(operation.target);
  add(operation.payoutToken);
  for (const log of logs) {
    add(EthAddress.fromString(log.address.toLowerCase()));
    const [selector] = log.topics;
    const event = TRANSFER_EVENTS.find(candidate => candidate.selector === selector);
    if (!event || !matchesTopicCount(event, log.topics.length)) {
      continue;
    }
    for (const index of event.partyTopics) {
      add(topicToAddress(log.topics[index]));
    }
  }
  return [...seen.values()];
}

function matchesTopicCount(event: { selector: Hex; topicCount: number }, count: number): boolean {
  // ERC-721 `Transfer` shares the ERC-20 selector and indexes the token id as one extra topic.
  return count === event.topicCount || (event.topicCount === 3 && count === 4);
}

/** An indexed `address` topic is the address left-padded to 32 bytes. */
function topicToAddress(topic: Hex): EthAddress {
  return EthAddress.fromString(`0x${topic.slice(-40).toLowerCase()}`);
}

export interface L1OperationScreenerOptions {
  sanctionsList: SanctionsList;
  /** When set, addresses the Predicate policy declines are also listed. */
  predicate?: PredicateScreenerConfig;
}

/**
 * The screen an L1 operation passes before it is priced and again before it is submitted: the SDN list first, which
 * is in memory and free, then the Predicate policy where one is configured, one API call per address. A Predicate
 * error propagates; the submitter defers the operation instead of executing it unscreened.
 */
export class L1OperationScreener {
  constructor(
    private readonly sanctionsList: SanctionsList,
    private readonly predicate?: Pick<PredicateScreener, 'isCompliant'>,
  ) {}

  /** The subset of `addresses` that is listed, in input order. */
  async screen(addresses: EthAddress[]): Promise<EthAddress[]> {
    const listed: EthAddress[] = [];
    for (const address of addresses) {
      if (this.sanctionsList.isListed(address)) {
        listed.push(address);
      } else if (this.predicate && !(await this.predicate.isCompliant(address))) {
        listed.push(address);
      }
    }
    return listed;
  }
}

export function createL1OperationScreener(options: L1OperationScreenerOptions): L1OperationScreener {
  return new L1OperationScreener(
    options.sanctionsList,
    options.predicate ? new PredicateScreener(options.predicate) : undefined,
  );
}
