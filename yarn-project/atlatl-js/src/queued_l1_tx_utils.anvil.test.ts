/**
 * The queue's drop-and-reuse behaviour against a real chain. Mainnet submission goes through a revert-protecting
 * relay that can silently drop a tx inside its window (see the relayer's `l1_submission_rpc`), and the relayer
 * answers the local expiry by re-submitting the operation at the freed nonce. The rest of the suite stubs the
 * base class, so nothing there covers the part that has to hold on-chain: that the nonce is really free, and that
 * a late-landing original cannot execute twice.
 *
 * Anvil reproduces both halves deterministically. `anvil_dropTransaction` is the relay dropping a tx, and mined
 * empty blocks are the clock the expiry reads — `L1TxUtils.isTxTimedOut` compares block timestamps, not wall
 * clock, so a test that only sleeps never expires anything and a node with mining off never expires anything
 * either.
 */
import { TimeoutError } from '@aztec/foundation/error';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import {
  type Hex,
  type PublicClient,
  type TestClient,
  createTestClient,
  createWalletClient,
  http,
  publicActions,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { type QueuedL1TxUtils, type SentL1Tx, createQueuedL1TxUtils } from './queued_l1_tx_utils.js';

/** Anvil's first dev account, funded at genesis. */
const ACCOUNT = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
/** Expiry in L1 seconds, not wall clock: the test mines the blocks that cross it. */
const TX_TIMEOUT_MS = 24_000;
/** A plain transfer to a second dev account: it always succeeds, so two sends differ only in nonce. */
const REQUEST = { to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as Hex, data: '0x' as Hex };

describe('QueuedL1TxUtils against anvil', () => {
  let anvil: ChildProcess;
  let url: string;
  let publicClient: PublicClient;
  let testClient: TestClient;
  let utils: QueuedL1TxUtils;
  /** Every raw tx the utils broadcast, so a dropped one can be put back on the chain later. */
  let rawTxs: Hex[];
  /** Every send of the current test, so teardown can wait out the monitor loops still polling. */
  let sent: SentL1Tx[];

  beforeAll(async () => {
    const port = await freePort();
    url = `http://127.0.0.1:${port}`;
    // Mining off: blocks are produced only by the test, which is what makes the expiry clock deterministic.
    anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', String(port), '--chain-id', '31337', '--no-mining'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForListening(anvil);
    publicClient = createTestClient({ chain: foundry, mode: 'anvil', transport: http(url) }).extend(
      publicActions,
    ) as unknown as PublicClient;
    testClient = createTestClient({ chain: foundry, mode: 'anvil', transport: http(url) });
  }, 30_000);

  afterAll(() => {
    anvil?.kill('SIGKILL');
    anvil?.stdout?.destroy();
    anvil?.stderr?.destroy();
  });

  // The loser of a nonce race is still being monitored when its test ends. Interrupting is not enough on its own:
  // the loop settles one poll later, and jest reports the timer it sleeps on as a leak if we do not wait for it.
  afterEach(async () => {
    utils?.interrupt();
    await Promise.allSettled(sent.map(tx => tx.settled));
  });

  beforeEach(() => {
    rawTxs = [];
    sent = [];
    // A recording transport is the only way to get the signed payload back: L1TxUtils returns a hash, and a
    // dropped tx cannot be re-broadcast from one.
    const recording = ((params: Parameters<ReturnType<typeof http>>[0]) => {
      const transport = http(url)(params);
      const request: typeof transport.request = args => {
        if (args.method === 'eth_sendRawTransaction') {
          rawTxs.push((args.params as [Hex])[0]);
        }
        return transport.request(args);
      };
      return { ...transport, request };
    }) as ReturnType<typeof http>;
    const wallet = createWalletClient({ account: ACCOUNT, chain: foundry, transport: recording }).extend(publicActions);
    utils = createQueuedL1TxUtils(wallet as any, {
      txTimeoutMs: TX_TIMEOUT_MS,
      stallTimeMs: TX_TIMEOUT_MS,
      checkIntervalMs: 50,
      maxSpeedUpAttempts: 0,
      gasLimitBufferPercentage: 0,
      priorityFeeRetryBumpPercentage: 0,
    });
  });

  /** Mines one block far enough ahead that the monitor loop sees the expiry cross. */
  async function expire(): Promise<void> {
    const { timestamp } = await publicClient.getBlock({ blockTag: 'latest' });
    await testClient.setNextBlockTimestamp({ timestamp: timestamp + BigInt(TX_TIMEOUT_MS / 1000 + 1) });
    await testClient.mine({ blocks: 1 });
  }

  /** The relay accepted the tx and then dropped it inside its window: it never reaches a block. */
  async function dropAndExpire(tx: SentL1Tx): Promise<void> {
    await testClient.dropTransaction({ hash: tx.txHash });
    await expire();
    await expect(tx.settled).rejects.toThrow(TimeoutError);
  }

  function senderNonce(): Promise<number> {
    return publicClient.getTransactionCount({ address: ACCOUNT.address, blockTag: 'latest' });
  }

  /** Sends through the queue and registers the result, so teardown can wait for its monitor loop. */
  async function send(): Promise<SentL1Tx> {
    const tx = await utils.sendTransaction(REQUEST);
    sent.push(tx);
    return tx;
  }

  it('reuses the nonce of a dropped tx, so a drop costs a re-submission and not a stranded gap', async () => {
    const before = await senderNonce();
    const dropped = await send();
    expect(dropped.state.nonce).toBe(before);
    await dropAndExpire(dropped);

    const resubmitted = await send();
    // The freed nonce, not `before + 1`: `lastSentNonce` is cleared on the NOT_MINED transition, so the send
    // takes the chain's count instead of its own lower bound.
    expect(resubmitted.state.nonce).toBe(before);

    await testClient.mine({ blocks: 1 });
    expect((await resubmitted.settled).status).toBe('success');
    expect(await senderNonce()).toBe(before + 1);
  }, 30_000);

  it('lands exactly one tx when the dropped original reappears at the reused nonce', async () => {
    const before = await senderNonce();
    const dropped = await send();
    const rawDropped = rawTxs.at(-1)!;
    await dropAndExpire(dropped);
    const resubmitted = await send();
    expect(resubmitted.state.nonce).toBe(before);

    // The relay was holding it after all: the original comes back at the nonce we just re-used. Which of the two
    // wins is the chain's call — the duplicate nonce can be refused outright or accepted as a replacement — and
    // the invariant is that the operation executes once either way.
    await publicClient
      .request({ method: 'eth_sendRawTransaction', params: [rawDropped] } as never)
      .catch(() => undefined);
    await testClient.mine({ blocks: 1 });

    expect(await senderNonce()).toBe(before + 1);
    const mined = await Promise.all(
      [dropped.txHash, resubmitted.txHash].map(hash =>
        publicClient
          .getTransactionReceipt({ hash })
          .then(() => true)
          .catch(() => false),
      ),
    );
    expect(mined.filter(Boolean)).toHaveLength(1);
  }, 30_000);
});

/** Binds port 0 to learn a free port, then hands it to anvil. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function waitForListening(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    let stderr = '';
    const onStdout = (data: Buffer) => {
      if (data.toString().includes('Listening on')) {
        child.stdout!.off('data', onStdout);
        child.stdout!.resume();
        child.stderr!.resume();
        resolve();
      }
    };
    child.stdout!.on('data', onStdout);
    child.stderr!.on('data', (data: Buffer) => (stderr += data.toString()));
    child.on('error', reject);
    child.on('exit', code => reject(new Error(`anvil exited with ${code}: ${stderr}`)));
  });
}
