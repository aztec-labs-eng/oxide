import { retryUntil } from '@aztec/foundation/retry';

import { afterEach, describe, expect, it } from '@jest/globals';
import { createPublicClient, http, parseAbi } from 'viem';

import { type FakeL1Rpc, REVERT, startFakeL1Rpc } from './fake_l1_rpc.js';

const abi = parseAbi(['function owner() view returns (address)', 'function execute() view returns (uint256)']);
const KNOWN = '0x0000000000000000000000000000000000000100';
const OTHER = '0x0000000000000000000000000000000000000200';
const OWNER = '0x00000000000000000000000000000000000000aa';

describe('startFakeL1Rpc', () => {
  let l1: FakeL1Rpc | undefined;

  afterEach(async () => {
    await l1?.stop();
    l1 = undefined;
  });

  it('answers a registered read, reverts by design, and records an unknown address or function', async () => {
    l1 = await startFakeL1Rpc({ contracts: { [KNOWN]: { abi, answers: { owner: OWNER, execute: REVERT } } } });
    const client = createPublicClient({ transport: http(l1.url) });

    expect(await client.getChainId()).toBe(31337);
    expect((await client.readContract({ address: KNOWN, abi, functionName: 'owner' })).toLowerCase()).toBe(OWNER);
    await expect(client.readContract({ address: KNOWN, abi, functionName: 'execute' })).rejects.toThrow(
      /reverts this call by design/,
    );
    await expect(client.readContract({ address: OTHER, abi, functionName: 'owner' })).rejects.toThrow(/no answer/);
    expect(l1.unknownCalls).toEqual([`${OTHER}:0x8da5cb5b`]);
    expect(l1.contractCalls).toEqual([`${KNOWN}:owner`, `${KNOWN}:execute`]);
  });

  it('makes a viem contract event watcher fall back from eth_newFilter to eth_getLogs', async () => {
    l1 = await startFakeL1Rpc({ contracts: {} });
    const client = createPublicClient({ transport: http(l1.url), pollingInterval: 50 });
    const seen = l1.methods;
    const unwatch = client.watchContractEvent({
      address: KNOWN,
      abi: parseAbi(['event Frozen(uint256 checkpointNumber)']),
      eventName: 'Frozen',
      onLogs: () => {},
    });
    try {
      await retryUntil(
        () =>
          (seen.includes('eth_newFilter') && seen.lastIndexOf('eth_blockNumber') > seen.indexOf('eth_newFilter')) ||
          undefined,
        'filter refused',
        5,
        0.05,
      );
      l1.advanceBlock();
      await retryUntil(() => seen.includes('eth_getLogs') || undefined, 'logs polled', 5, 0.05);
    } finally {
      unwatch();
    }
    expect(seen.filter(method => method === 'eth_newFilter')).toHaveLength(1);
    expect(seen.indexOf('eth_newFilter')).toBeLessThan(seen.indexOf('eth_getLogs'));
    expect(l1.unknownCalls).toEqual([]);
  }, 20_000);
});
