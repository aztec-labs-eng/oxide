import { EthAddress } from '@aztec/aztec.js/addresses';

import { addressKey } from '@oxide/watcher-lib/address-key';
import type { SanctionsList } from '@oxide/watcher-lib/sanctions';

import {
  type Hex,
  type Log,
  decodeEventLog,
  hexToNumber,
  parseAbiItem,
  size,
  slice,
  stringToHex,
  toEventSelector,
} from 'viem';

import type { PendingL1Operation } from '../state/types.js';
import type { PredicateScreener } from './predicate_screener.js';

/**
 * The screen an L1 operation passes after it is simulated and before it is submitted. It checks `target`,
 * `payoutToken`, every log emitter, and the parties that each known event names (`EVENT_PARTIES`) against the SDN list
 * first, which is in memory and free, then the Predicate policy where one is configured, one API call per address. A
 * Predicate error, or an event whose parties cannot be screened, propagates; the submitter defers the operation
 * instead of executing it unscreened.
 */
export class L1OperationScreener {
  constructor(
    private readonly sanctionsList: SanctionsList,
    private readonly predicate?: Pick<PredicateScreener, 'isCompliant'>,
  ) {}

  /** Returns sanction addresses or the addresses flagged by Predicate (if predicate is provided). */
  async screen(operation: PendingL1Operation, logs: readonly Log[]): Promise<EthAddress[]> {
    const listed: EthAddress[] = [];
    for (const address of this.#collectScreenedAddresses(operation, logs)) {
      if (this.sanctionsList.isListed(address)) {
        listed.push(address);
      } else if (this.predicate && !(await this.predicate.isCompliant(address))) {
        listed.push(address);
      }
    }
    return listed;
  }

  #collectScreenedAddresses(operation: PendingL1Operation, logs: readonly Log[]): EthAddress[] {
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
      EVENT_PARTIES.get(log.topics[0]!)?.(log)?.forEach(add);
    }
    return [...seen.values()];
  }
}

/** ERC-20 `Transfer` has three topics: the selector and the indexed `from` and `to`. */
const TRANSFER_SELECTOR = toEventSelector('Transfer(address,address,uint256)');

/** CCTP V2 burn. It mints on another chain, so no `Transfer` names its recipient. */
const DEPOSIT_FOR_BURN_EVENT = parseAbiItem(
  'event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)',
);
const DEPOSIT_FOR_BURN_SELECTOR = toEventSelector(DEPOSIT_FOR_BURN_EVENT);

/** Across SpokePool deposit. A relayer fills it on another chain, so no `Transfer` names its recipient. */
const FUNDS_DEPOSITED_EVENT = parseAbiItem(
  'event FundsDeposited(bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 indexed destinationChainId, uint256 indexed depositId, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline, bytes32 indexed depositor, bytes32 recipient, bytes32 exclusiveRelayer, bytes message)',
);
const FUNDS_DEPOSITED_SELECTOR = toEventSelector(FUNDS_DEPOSITED_EVENT);

const EVENT_PARTIES = new Map<Hex, (log: Log) => EthAddress[]>([
  [TRANSFER_SELECTOR, transferParties],
  [DEPOSIT_FOR_BURN_SELECTOR, burnParties],
  [FUNDS_DEPOSITED_SELECTOR, acrossDepositParties],
]);

function transferParties(log: Log): EthAddress[] {
  const [, from, to, ...rest] = log.topics;
  return from === undefined || to === undefined || rest.length > 0
    ? []
    : [bytes32ToAddress(from), bytes32ToAddress(to)];
}

/** Circle's forwarding hook: `bytes24("cctp-forward")`, `uint32` version, `uint32` length, then the data. */
const FORWARD_MAGIC = stringToHex('cctp-forward', { size: 24 });
const FORWARD_HOOK_VERSION = 0;
const FORWARD_HOOK_HEADER_SIZE = 24 + 4 + 4;
/** A HyperCore forward's data: the recipient, then a `uint32` dex. */
const HYPERCORE_FORWARD_DATA_SIZE = 20 + 4;

function burnParties(log: Log): EthAddress[] {
  const { mintRecipient, hookData } = decodeEventLog({
    abi: [DEPOSIT_FOR_BURN_EVENT],
    data: log.data,
    topics: log.topics,
  }).args;
  if (!isEvmAddress(mintRecipient)) {
    throw new Error(`CCTP burn mints to non-EVM recipient ${mintRecipient}, which cannot be screened`);
  }
  const parties = [bytes32ToAddress(mintRecipient)];
  if (size(hookData) < FORWARD_HOOK_HEADER_SIZE || slice(hookData, 0, 24) !== FORWARD_MAGIC) {
    return parties;
  }
  const version = hexToNumber(slice(hookData, 24, 28));
  const dataSize = hexToNumber(slice(hookData, 28, FORWARD_HOOK_HEADER_SIZE));
  // Only a direct forward (no data) and a HyperCore forward have a known recipient.
  if (
    version !== FORWARD_HOOK_VERSION ||
    dataSize !== size(hookData) - FORWARD_HOOK_HEADER_SIZE ||
    (dataSize !== 0 && dataSize !== HYPERCORE_FORWARD_DATA_SIZE)
  ) {
    throw new Error(`CCTP burn carries a forward hook that cannot be screened: ${hookData}`);
  }
  if (dataSize === HYPERCORE_FORWARD_DATA_SIZE) {
    parties.push(EthAddress.fromString(slice(hookData, FORWARD_HOOK_HEADER_SIZE, FORWARD_HOOK_HEADER_SIZE + 20)));
  }
  return parties;
}

function acrossDepositParties(log: Log): EthAddress[] {
  const { depositor, recipient, message } = decodeEventLog({
    abi: [FUNDS_DEPOSITED_EVENT],
    data: log.data,
    topics: log.topics,
  }).args;
  // Across refunds an unfilled deposit to the depositor.
  if (!isEvmAddress(depositor)) {
    throw new Error(`Across deposit refunds to non-EVM depositor ${depositor}, which cannot be screened`);
  }
  if (!isEvmAddress(recipient)) {
    throw new Error(`Across deposit fills to non-EVM recipient ${recipient}, which cannot be screened`);
  }
  // With a message, the fill calls the recipient, which can send the funds to any address.
  if (message !== '0x') {
    throw new Error(`Across deposit carries a message that cannot be screened: ${message}`);
  }
  return [bytes32ToAddress(depositor), bytes32ToAddress(recipient)];
}

/** A non-EVM address fills all 32 bytes. */
function isEvmAddress(value: Hex): boolean {
  return BigInt(value) >> 160n === 0n;
}

function bytes32ToAddress(value: Hex): EthAddress {
  return EthAddress.fromString(`0x${value.slice(-40).toLowerCase()}`);
}
