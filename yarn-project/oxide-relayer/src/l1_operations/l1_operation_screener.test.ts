import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';

import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { describe, expect, it, jest } from '@jest/globals';
import {
  type Hex,
  type Log,
  concatHex,
  encodeAbiParameters,
  numberToHex,
  pad,
  size,
  stringToHex,
  toEventSelector,
} from 'viem';

import type { PendingL1Operation } from '../state/types.js';
import { L1OperationScreener } from './l1_operation_screener.js';

const TARGET = EthAddress.random();
const PAYOUT_TOKEN = EthAddress.random();
const FROM = EthAddress.random();
const TO = EthAddress.random();
const EMITTER = EthAddress.random();
const DEPOSITOR = EthAddress.random();
/** The pseudo-token `eth_simulateV1` emits synthetic ETH `Transfer` logs from, as the RPC spells it. */
const ETH_PSEUDO_TOKEN = `0x${'ee'.repeat(20)}` as Hex;

const TRANSFER = toEventSelector('Transfer(address,address,uint256)');
const APPROVAL = toEventSelector('Approval(address,address,uint256)');
const DEPOSIT_FOR_BURN = toEventSelector(
  'DepositForBurn(address,uint256,address,bytes32,uint32,bytes32,bytes32,uint256,uint32,bytes)',
);
const FUNDS_DEPOSITED = toEventSelector(
  'FundsDeposited(bytes32,bytes32,uint256,uint256,uint256,uint256,uint32,uint32,uint32,bytes32,bytes32,bytes32,bytes)',
);
const FORWARD_MAGIC = stringToHex('cctp-forward', { size: 24 });
const FORWARD_HOOK_VERSION = '0x00000000';
const HYPERCORE_SPOT_DEX = '0xffffffff';

const OPERATION: PendingL1Operation = {
  operationId: `0x${'ab'.repeat(32)}`,
  broadcaster: AztecAddress.fromBigIntUnsafe(7n),
  l2TxHash: '0xl2tx',
  l2BlockNumber: 5n,
  target: TARGET,
  payoutToken: PAYOUT_TOKEN,
  calldata: Buffer.from('deadbeef', 'hex'),
  condition: L1OperationCondition.immediate(),
  status: 'pending',
  attempts: 0,
};

function topic(address: EthAddress): Hex {
  return pad(address.toString() as Hex, { size: 32 });
}

function log(address: EthAddress | Hex, topics: Hex[]): Log {
  return {
    address: typeof address === 'string' ? address : (address.toString() as Hex),
    topics,
    data: '0x',
  } as unknown as Log;
}

function burnLog(mintRecipient: Hex, hookData: Hex): Log {
  const data = encodeAbiParameters(
    [
      { type: 'uint256' },
      { type: 'bytes32' },
      { type: 'uint32' },
      { type: 'bytes32' },
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'bytes' },
    ],
    [1_000_000n, mintRecipient, 6, pad('0x01'), pad('0x'), 1_000n, hookData],
  );
  const topics = [DEPOSIT_FOR_BURN, topic(PAYOUT_TOKEN), topic(TARGET), pad('0x03e8')];
  return { ...log(EMITTER, topics), data } as Log;
}

function acrossDepositLog(recipient: Hex, message: Hex, depositor: Hex = topic(DEPOSITOR)): Log {
  const data = encodeAbiParameters(
    [
      { type: 'bytes32' },
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint32' },
      { type: 'uint32' },
      { type: 'uint32' },
      { type: 'bytes32' },
      { type: 'bytes32' },
      { type: 'bytes' },
    ],
    [topic(PAYOUT_TOKEN), topic(PAYOUT_TOKEN), 1_000_000n, 990_000n, 1, 2, 0, recipient, pad('0x'), message],
  );
  const topics = [FUNDS_DEPOSITED, pad('0xa4b1'), pad('0x07'), depositor];
  return { ...log(EMITTER, topics), data } as Log;
}

function forwardHook(data: Hex): Hex {
  return concatHex([FORWARD_MAGIC, FORWARD_HOOK_VERSION, numberToHex(size(data), { size: 4 }), data]);
}

function keys(addresses: EthAddress[]): string[] {
  return addresses.map(address => address.toString().toLowerCase());
}

/** Lists every address, so `screen` returns the full set the operation and logs expose. */
const listAll = { isListed: (_address: EthAddress) => true };
const collectScreenedAddresses = (operation: PendingL1Operation, logs: Log[]) =>
  new L1OperationScreener(listAll).screen(operation, logs);

describe('L1OperationScreener.screen collects', () => {
  it('always includes the target and the payout token', async () => {
    expect(keys(await collectScreenedAddresses(OPERATION, []))).toEqual(keys([TARGET, PAYOUT_TOKEN]));
  });

  it('collects both parties of an ERC-20 Transfer and its emitter', async () => {
    const logs = [log(EMITTER, [TRANSFER, topic(FROM), topic(TO)])];
    expect(keys(await collectScreenedAddresses(OPERATION, logs))).toEqual(
      keys([TARGET, PAYOUT_TOKEN, EMITTER, FROM, TO]),
    );
  });

  it('collects the parties of the synthetic ETH transfer log traceTransfers emits', async () => {
    const logs = [log(ETH_PSEUDO_TOKEN, [TRANSFER, topic(FROM), topic(TO)])];
    expect(keys(await collectScreenedAddresses(OPERATION, logs))).toEqual([
      ...keys([TARGET, PAYOUT_TOKEN]),
      ETH_PSEUDO_TOKEN.toLowerCase(),
      ...keys([FROM, TO]),
    ]);
  });

  it('collects only the emitter of an unrelated event', async () => {
    const logs = [log(EMITTER, [APPROVAL, topic(FROM), topic(TO)])];
    expect(keys(await collectScreenedAddresses(OPERATION, logs))).toEqual(keys([TARGET, PAYOUT_TOKEN, EMITTER]));
  });

  it('ignores the topics of a Transfer log whose topic count is not the ERC-20 one', async () => {
    const tokenId = pad('0x2a', { size: 32 });
    const logs = [log(EMITTER, [TRANSFER, topic(FROM)]), log(EMITTER, [TRANSFER, topic(FROM), topic(TO), tokenId])];
    expect(keys(await collectScreenedAddresses(OPERATION, logs))).toEqual(keys([TARGET, PAYOUT_TOKEN, EMITTER]));
  });

  it('collects the mint recipient of a CCTP burn', async () => {
    const logs = [burnLog(topic(TO), forwardHook('0x'))];
    expect(keys(await collectScreenedAddresses(OPERATION, logs))).toEqual(keys([TARGET, PAYOUT_TOKEN, EMITTER, TO]));
  });

  it('collects the HyperCore recipient of a CCTP forward to HyperCore', async () => {
    const hookData = forwardHook(concatHex([TO.toString() as Hex, HYPERCORE_SPOT_DEX]));
    const logs = [burnLog(topic(FROM), hookData)];
    expect(keys(await collectScreenedAddresses(OPERATION, logs))).toEqual(
      keys([TARGET, PAYOUT_TOKEN, EMITTER, FROM, TO]),
    );
  });

  it('ignores a hook that is not a forward', async () => {
    const notForward = concatHex([
      pad('0x01', { size: 24 }),
      FORWARD_HOOK_VERSION,
      numberToHex(20, { size: 4 }),
      FROM.toString() as Hex,
    ]);
    const logs = [burnLog(topic(TO), notForward)];
    expect(keys(await collectScreenedAddresses(OPERATION, logs))).toEqual(keys([TARGET, PAYOUT_TOKEN, EMITTER, TO]));
  });

  const hyperCoreData = concatHex([FROM.toString() as Hex, HYPERCORE_SPOT_DEX]);
  it.each([
    [
      'an unknown version',
      concatHex([FORWARD_MAGIC, numberToHex(1, { size: 4 }), numberToHex(24, { size: 4 }), hyperCoreData]),
    ],
    [
      'a declared length above the data',
      concatHex([FORWARD_MAGIC, FORWARD_HOOK_VERSION, numberToHex(24, { size: 4 }), '0x1234']),
    ],
    [
      'a declared length below the data',
      concatHex([FORWARD_MAGIC, FORWARD_HOOK_VERSION, numberToHex(0, { size: 4 }), hyperCoreData]),
    ],
    ['data that is neither empty nor a HyperCore forward', forwardHook('0x1234')],
  ])('rejects a forward hook with %s', async (_case, hookData) => {
    await expect(collectScreenedAddresses(OPERATION, [burnLog(topic(TO), hookData as Hex)])).rejects.toThrow(
      `CCTP burn carries a forward hook that cannot be screened: ${hookData}`,
    );
  });

  it('rejects a CCTP burn to a recipient that is not an Ethereum address', async () => {
    const mintRecipient: Hex = `0x${'11'.repeat(32)}`;
    await expect(collectScreenedAddresses(OPERATION, [burnLog(mintRecipient, '0x')])).rejects.toThrow(
      `CCTP burn mints to non-EVM recipient ${mintRecipient}, which cannot be screened`,
    );
  });

  it('collects the depositor and the recipient of an Across deposit', async () => {
    const logs = [acrossDepositLog(topic(TO), '0x')];
    expect(keys(await collectScreenedAddresses(OPERATION, logs))).toEqual(
      keys([TARGET, PAYOUT_TOKEN, EMITTER, DEPOSITOR, TO]),
    );
  });

  it('rejects an Across deposit from a depositor that is not an Ethereum address', async () => {
    const depositor: Hex = `0x${'11'.repeat(32)}`;
    await expect(collectScreenedAddresses(OPERATION, [acrossDepositLog(topic(TO), '0x', depositor)])).rejects.toThrow(
      `Across deposit refunds to non-EVM depositor ${depositor}, which cannot be screened`,
    );
  });

  it('rejects an Across deposit to a recipient that is not an Ethereum address', async () => {
    const recipient: Hex = `0x${'11'.repeat(32)}`;
    await expect(collectScreenedAddresses(OPERATION, [acrossDepositLog(recipient, '0x')])).rejects.toThrow(
      `Across deposit fills to non-EVM recipient ${recipient}, which cannot be screened`,
    );
  });

  it('rejects an Across deposit with a message', async () => {
    await expect(collectScreenedAddresses(OPERATION, [acrossDepositLog(topic(TO), '0x1234')])).rejects.toThrow(
      'Across deposit carries a message that cannot be screened: 0x1234',
    );
  });

  it('deduplicates addresses across the tuple and the logs', async () => {
    const logs = [
      log(PAYOUT_TOKEN, [TRANSFER, topic(TARGET), topic(TO)]),
      log(PAYOUT_TOKEN, [TRANSFER, topic(TO), topic(TARGET)]),
    ];
    expect(keys(await collectScreenedAddresses(OPERATION, logs))).toEqual(keys([TARGET, PAYOUT_TOKEN, TO]));
  });
});

describe('L1OperationScreener', () => {
  const listOf = (...listed: EthAddress[]) => ({
    isListed: (address: EthAddress) => listed.some(entry => entry.equals(address)),
  });

  it('returns the SDN hits in order of first sight', async () => {
    const screener = new L1OperationScreener(listOf(TO, TARGET));
    const listed = await screener.screen(OPERATION, [log(EMITTER, [TRANSFER, topic(FROM), topic(TO)])]);
    expect(keys(listed)).toEqual(keys([TARGET, TO]));
  });

  it('returns the addresses Predicate declines', async () => {
    const isCompliant = jest.fn((address: EthAddress) => Promise.resolve(!address.equals(FROM)));
    const screener = new L1OperationScreener(listOf(), { isCompliant });
    expect(keys(await screener.screen(OPERATION, [log(TARGET, [TRANSFER, topic(FROM), topic(TO)])]))).toEqual(
      keys([FROM]),
    );
    expect(isCompliant).toHaveBeenCalledTimes(4);
  });

  it('does not ask Predicate about an address the SDN list already lists', async () => {
    const isCompliant = jest.fn((_address: EthAddress) => Promise.resolve(true));
    const screener = new L1OperationScreener(listOf(TARGET), { isCompliant });
    expect(keys(await screener.screen(OPERATION, []))).toEqual(keys([TARGET]));
    expect(isCompliant).toHaveBeenCalledTimes(1);
    expect(isCompliant.mock.calls[0][0].equals(PAYOUT_TOKEN)).toBe(true);
  });

  it('propagates a Predicate error', async () => {
    const isCompliant = jest.fn((_address: EthAddress) => Promise.reject(new Error('predicate down')));
    const screener = new L1OperationScreener(listOf(), { isCompliant });
    await expect(screener.screen(OPERATION, [])).rejects.toThrow('predicate down');
  });

  it('skips Predicate when it is not configured', async () => {
    const screener = new L1OperationScreener(listOf());
    expect(await screener.screen(OPERATION, [])).toEqual([]);
  });
});
