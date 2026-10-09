import { describe, expect, test } from '@jest/globals';
import type { Address, PublicClient } from 'viem';

import { getForwardingTableRows, getForwardingTableTokens } from './forwarding_table.js';

const TABLE = '0x1111111111111111111111111111111111111111' as Address;
const DAI = '0x2222222222222222222222222222222222222222' as Address;
const USDC = '0x3333333333333333333333333333333333333333' as Address;
const DAI_PORTAL = '0x4444444444444444444444444444444444444444' as Address;
const USDC_PORTAL = '0x5555555555555555555555555555555555555555' as Address;

function log(blockNumber: bigint, logIndex: number, args: Record<string, unknown>) {
  return { blockNumber, logIndex, args };
}

function client(setLogs: unknown[], removedLogs: unknown[]): PublicClient {
  return {
    getContractEvents: ({ eventName }: { eventName: string }) =>
      Promise.resolve(eventName === 'RowSet' ? setLogs : removedLogs),
  } as unknown as PublicClient;
}

describe('getForwardingTableRows', () => {
  test('applies RowSet and RowRemoved in log order', async () => {
    const rows = await getForwardingTableRows(
      client(
        [
          log(1n, 0, { token: DAI, portal: DAI_PORTAL, tip: 1n, depositFee: 0n }),
          log(1n, 1, { token: USDC, portal: USDC_PORTAL, tip: 2n, depositFee: 3n }),
          log(3n, 0, { token: DAI, portal: DAI_PORTAL, tip: 4n, depositFee: 5n }),
        ],
        [log(2n, 0, { token: USDC })],
      ),
      TABLE,
    );
    expect(rows).toEqual([{ token: DAI, portal: DAI_PORTAL, tip: 4n, depositFee: 5n }]);
    expect(await getForwardingTableTokens(client([], []), TABLE)).toEqual([]);
  });
});
