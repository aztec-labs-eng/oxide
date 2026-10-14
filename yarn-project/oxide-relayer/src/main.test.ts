import { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';
import type { Chain, LocalAccount, PublicClient, Transport, WalletClient } from 'viem';

import type { ResolvedManifestDeployment } from './config/deployment_env_manifest.js';
import { L1TxQueue } from './l1/l1_tx_queue.js';
import {
  assertNodeRollupVersion,
  assertSimulateV1Supported,
  recordBroadcaster,
  selectPayoutTokens,
  stopWorkers,
} from './main.js';

const READ_RPC_URL = 'https://eth-mainnet.example.com/v2/secret-api-key';

function clientAnsweringWith(outcome: Promise<unknown>) {
  return { simulateBlocks: () => outcome } as unknown as Parameters<typeof assertSimulateV1Supported>[0];
}

describe('assertSimulateV1Supported', () => {
  it('passes when the read RPC answers the probe', async () => {
    await expect(
      assertSimulateV1Supported(clientAnsweringWith(Promise.resolve([{ calls: [] }])), READ_RPC_URL),
    ).resolves.toBeUndefined();
  });

  it('fails startup on a method-not-found error, naming the host but not the URL', async () => {
    const error = Object.assign(new Error('the method eth_simulateV1 does not exist/is not available'), {
      code: -32601,
    });
    await expect(assertSimulateV1Supported(clientAnsweringWith(Promise.reject(error)), READ_RPC_URL)).rejects.toThrow(
      'l1-operations mode needs a read RPC that supports eth_simulateV1; eth-mainnet.example.com answered: ' +
        'the method eth_simulateV1 does not exist/is not available',
    );
    await expect(
      assertSimulateV1Supported(clientAnsweringWith(Promise.reject(error)), READ_RPC_URL),
    ).rejects.not.toThrow('secret-api-key');
  });

  it('fails startup on a plain-text HTTP error', async () => {
    await expect(
      assertSimulateV1Supported(
        clientAnsweringWith(Promise.reject(new Error('HTTP request failed. Status: 403 only core evm requests'))),
        READ_RPC_URL,
      ),
    ).rejects.toThrow('eth-mainnet.example.com answered: HTTP request failed. Status: 403 only core evm requests');
  });
});

describe('selectPayoutTokens', () => {
  const entryToken = EthAddress.random();
  const dai = EthAddress.random();
  const sUsds = EthAddress.random();

  /** Answers `decimals()` from `decimalsOf`, 18 by default, and records each token it reads. */
  function fakeClient(read: EthAddress[], decimalsOf: (token: EthAddress) => number = () => 18) {
    return {
      readContract: ({ address, functionName }: { address: string; functionName: string }) => {
        expect(functionName).toBe('decimals');
        const token = EthAddress.fromString(address);
        read.push(token);
        return Promise.resolve(decimalsOf(token));
      },
    } as unknown as Parameters<typeof selectPayoutTokens>[0];
  }

  it('defaults to the token of the manifest entry and checks its decimals', async () => {
    const read: EthAddress[] = [];
    await expect(selectPayoutTokens(fakeClient(read), undefined, { token: entryToken })).resolves.toEqual([entryToken]);
    expect(read).toEqual([entryToken]);
  });

  it('takes the configured tokens in place of the entry token and checks the decimals of each', async () => {
    const read: EthAddress[] = [];
    await expect(selectPayoutTokens(fakeClient(read), [dai, sUsds], { token: entryToken })).resolves.toEqual([
      dai,
      sUsds,
    ]);
    expect(read).toEqual([dai, sUsds]);
  });

  it('fails startup when the entry token does not have 18 decimals', async () => {
    await expect(
      selectPayoutTokens(
        fakeClient([], () => 6),
        undefined,
        { token: entryToken },
      ),
    ).rejects.toThrow(
      `payout token ${entryToken.toString()} has 6 decimals; the relayer prices payouts as 18-decimal USD`,
    );
  });

  it('fails startup when one configured token does not have 18 decimals', async () => {
    const decimalsOf = (token: EthAddress) => (token.equals(sUsds) ? 6 : 18);
    await expect(selectPayoutTokens(fakeClient([], decimalsOf), [dai, sUsds], { token: entryToken })).rejects.toThrow(
      `payout token ${sUsds.toString()} has 6 decimals`,
    );
  });
});

describe('assertNodeRollupVersion', () => {
  const portal = EthAddress.fromString('0x00000000000000000000000000000000000000a1');
  const pinned = { label: 'v4', publicConfig: { portal, rollupVersion: 4n } } as ResolvedManifestDeployment;

  it("passes when the node follows the pinned entry's rollup", () => {
    expect(() => assertNodeRollupVersion(4n, pinned)).not.toThrow();
  });

  it('refuses to start on another rollup, naming both versions and the pinned entry', () => {
    expect(() => assertNodeRollupVersion(5n, pinned)).toThrow(
      `node reports rollup version 5, but the pinned entry v4:${portal.toString()} is on 4`,
    );
  });
});

describe('recordBroadcaster', () => {
  const deployment = (portal: string, broadcaster: AztecAddress): ResolvedManifestDeployment =>
    ({
      label: portal,
      publicConfig: { portal: EthAddress.fromString(portal), broadcaster },
    }) as unknown as ResolvedManifestDeployment;
  const a = '0x00000000000000000000000000000000000000aa';
  const b = '0x00000000000000000000000000000000000000bb';
  const c = '0x00000000000000000000000000000000000000cc';

  it('reports every portal on a broadcaster once a second one is served, and nothing before', () => {
    const served = new Map<string, string[]>();
    const shared = AztecAddress.fromStringUnsafe('0x' + '01'.repeat(32));
    expect(recordBroadcaster(served, deployment(a, shared))).toBeUndefined();
    expect(
      recordBroadcaster(served, deployment(b, AztecAddress.fromStringUnsafe('0x' + '02'.repeat(32)))),
    ).toBeUndefined();
    expect(recordBroadcaster(served, deployment(c, shared))).toEqual([a, c]);
  });
});

describe('stopWorkers', () => {
  it('stops a worker whose run waits on a batch that the L1 tx queue holds', async () => {
    // The first tx stays in the pool unmined, so the queue holds the next batch.
    let blockNumber = 1n;
    const client = {
      account: { address: '0x00000000000000000000000000000000000000aa' },
      getBlockNumber: () => Promise.resolve(blockNumber),
      getTransactionCount: ({ blockTag }: { blockTag: 'pending' | 'latest' }) =>
        Promise.resolve(blockTag === 'pending' ? 1 : 0),
      sendTransaction: () => Promise.resolve(`0x${'11'.repeat(32)}`),
    };
    const l1TxQueue = new L1TxQueue({
      client: client as unknown as PublicClient,
      wallet: client as unknown as WalletClient<Transport, Chain, LocalAccount>,
      blockWindow: 1,
      pollIntervalMs: 1,
    });
    const held = await l1TxQueue.enqueue(send =>
      send({
        to: '0x0000000000000000000000000000000000000001',
        gas: 21_000n,
        maxFeePerGas: 10n,
        maxPriorityFeePerGas: 1n,
      }),
    );
    // Like a stopping worker, the stop waits for the run, which waits on the queue.
    const run = l1TxQueue.enqueue(() => Promise.resolve());
    const worker = {
      stop: () =>
        run.then(
          () => {},
          () => {},
        ),
    };

    await stopWorkers([worker], l1TxQueue);
    await expect(run).rejects.toThrow('stopped before queued work could run');

    // Let the monitor of the held tx expire.
    blockNumber += 10n;
    await expect(held.settled).rejects.toThrow('is not in a block');
  });
});
