import { createExtendedL1Client } from '@aztec/ethereum/client';
import { type L1TxState, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import { retryUntil } from '@aztec/foundation/retry';
import { sleep } from '@aztec/foundation/sleep';

import { type QueuedL1TxUtils, createQueuedL1TxUtils } from '@atlatl/atlatl-js/queued_l1_tx_utils.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Hex } from 'viem';

import type { RunConfig } from './cli/config.js';
import { FlashbotsProtectEmulator } from './flashbots_protect_emulator.js';
import { deriveRelayerL1TxUtilsConfig } from './l1_tx_utils_config.js';
import { openSqliteStateStore } from './state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from './state/test_fixtures.js';
import type { StateStore } from './state/types.js';

/**
 * OX-938: the relayer's L1 submission stack against documented Flashbots Protect RPC behavior.
 *
 * Drives the exact production construction (`createQueuedL1TxUtils` over the relayer's derived L1TxUtils config and
 * sqlite-backed tx store) at a Protect-emulating proxy (see FlashbotsProtectEmulator) instead of a public node, and
 * locks in what happens to dropped txs and nonces: private txs are invisible to every read, are dropped instead of
 * mined, and timeout cancellations are free cancellation requests rather than on-chain replacements.
 */
describe('relayer L1 submission via a Flashbots Protect shaped RPC', () => {
  // Anvil dev account 0.
  const SENDER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
  const RECIPIENT = `0x${'99'.repeat(20)}` as Hex;
  const GAS_PRICE = { maxFeePerGas: 10_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
  const TEST_TIMEOUT_MS = 90_000;

  /** Shipped operator defaults: 60s timeout, cancel on timeout, no priority-fee floor. */
  const RELAYER_CONFIG = {
    gasSafetyMultiplier: 1.2,
    maxFeePerGas: 100_000_000_000n,
    l1TxTimeoutMs: 60_000,
    l1MinPriorityFeePerGasGwei: 0,
    l1CancelTxOnTimeout: true,
  } as RunConfig;

  const anvilPort = 40_000 + Math.floor(Math.random() * 10_000);
  const anvilUrl = `http://127.0.0.1:${anvilPort}`;
  let anvil: ChildProcess;

  let emulator: FlashbotsProtectEmulator;
  let store: StateStore;
  let stateDir: string;
  let l1TxUtils: QueuedL1TxUtils;
  let minerRunning = false;
  let miner: Promise<void>;

  beforeAll(async () => {
    // Manual mining only: the emulator decides which private txs each block includes.
    anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', String(anvilPort), '--no-mining'], { stdio: 'ignore' });
    await retryUntil(
      () =>
        fetch(anvilUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'eth_blockNumber', params: [] }),
        }).then(
          () => true,
          () => false,
        ),
      'anvil ready',
      15,
    );
  });

  afterAll(() => {
    anvil.kill();
  });

  beforeEach(async () => {
    emulator = new FlashbotsProtectEmulator(anvilUrl);
    await emulator.start();
    stateDir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-flashbots-'));
    store = await openSqliteStateStore(path.join(stateDir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
    // The production wiring from runRelayer: extended client at the operator's --l1-rpc (here the Protect
    // emulator), the relayer's derived monitoring config, and the sqlite store as IL1TxStore.
    l1TxUtils = createQueuedL1TxUtils(
      createExtendedL1Client([emulator.url], SENDER_KEY),
      store,
      deriveRelayerL1TxUtilsConfig(RELAYER_CONFIG),
    );
    // Each emulator block advances L1 time by 12s, so L1TxUtils' L1-timestamp-based timeouts (60s tx
    // timeout, 72s unseen-cancel-dropped) elapse in under a wall-clock second per stage.
    minerRunning = true;
    miner = (async () => {
      while (minerRunning) {
        await emulator.mineBlock();
        await sleep(120);
      }
    })();
  });

  afterEach(async () => {
    await l1TxUtils.waitMonitoringStopped(30);
    minerRunning = false;
    await miner;
    await emulator.stop();
    await store.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const send = () =>
    l1TxUtils.sendTransactionWithGasPrice({ to: RECIPIENT, data: '0x', value: 0n }, { gasLimit: 21_000n }, GAS_PRICE);

  const senderAccount = () => l1TxUtils.getSenderAddress().toString();

  const waitForStatus = (state: L1TxState, status: TxUtilsState) =>
    retryUntil(
      async () => (await store.loadState(senderAccount(), state.id))?.status === status,
      `state ${state.id} reaches ${TxUtilsState[status]}`,
      60,
      0.2,
    );

  const latestNonce = async () =>
    await l1TxUtils.client.getTransactionCount({ address: senderAccount() as Hex, blockTag: 'latest' });

  /** Monitors nonce-stacked txs concurrently, so they share one timeout window rather than timing out in series. */
  const expectAllTimeOut = async (...states: L1TxState[]) => {
    const settled = await Promise.allSettled(states.map(state => l1TxUtils.monitor(state)));
    for (const result of settled) {
      expect(result.status).toBe('rejected');
      expect((result as PromiseRejectedResult).reason).toMatchObject({
        message: expect.stringMatching(/timed out/),
      });
    }
  };

  it(
    'confirms a tx that Protect includes within the relayer timeout',
    async () => {
      const { txHash, state } = await send();
      const receipt = await l1TxUtils.monitor(state);
      expect(receipt.status).toBe('success');
      expect(emulator.includedTxs).toContain(txHash);
      expect(emulator.cancellations).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'cancels a never-included tx for free and reuses its nonce for the retry',
    async () => {
      emulator.includePrivateTxs = false;
      const nonceBefore = await latestNonce();
      const balanceBefore = await l1TxUtils.getSenderBalance();

      const { txHash, state } = await send();
      await expect(l1TxUtils.monitor(state)).rejects.toThrow(/timed out/);

      // The timeout cancellation is the documented Protect cancellation shape (same nonce, from == to, empty
      // data), so Protect discards the original instead of mining a 21k self-send.
      await retryUntil(() => emulator.cancellations.length === 1, 'cancellation honored', 60, 0.2);
      expect(emulator.cancellations[0].cancelledTxHash).toBe(txHash);
      await waitForStatus(state, TxUtilsState.NOT_MINED);

      // Neither the original nor the cancellation landed on-chain: nonce unconsumed, nothing spent.
      expect(await latestNonce()).toBe(nonceBefore);
      expect(await l1TxUtils.getSenderBalance()).toBe(balanceBefore);

      // NOT_MINED cleared the local nonce lower bound, so fresh work reuses the freed nonce and confirms.
      emulator.includePrivateTxs = true;
      const retry = await send();
      expect(retry.state.nonce).toBe(state.nonce);
      const receipt = await l1TxUtils.monitor(retry.state);
      expect(receipt.status).toBe('success');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'recovers a nonce-stacked tx once Protect drops it out of its retry window',
    async () => {
      emulator.includePrivateTxs = false;
      const a = await send();
      // Protect's pending-nonce reads cannot see the private tx at nonce n, so the second send falls back to the
      // local lastSentNonce lower bound and stacks at n+1.
      const b = await send();
      expect(b.state.nonce).toBe(a.state.nonce + 1);

      await expectAllTimeOut(a.state, b.state);
      await waitForStatus(a.state, TxUtilsState.NOT_MINED);
      await waitForStatus(b.state, TxUtilsState.NOT_MINED);

      // Only the executable-nonce tx was cancelled. The stacked tx looked already-dropped to the cancellation
      // path (pending nonce below it), so no cancellation was ever sent for it...
      expect(emulator.cancellations.map(c => c.cancelledTxHash)).toEqual([a.txHash]);

      // ...meaning it stays privately pending until Protect's own retry window (25 blocks) expires.
      await retryUntil(() => emulator.droppedTxs.includes(b.txHash), 'stacked tx dropped by Protect', 60, 0.2);
      expect(emulator.pendingPrivateTxCount()).toBe(0);

      // With both gone the nonce sequence restarts where it began and fresh work confirms.
      emulator.includePrivateTxs = true;
      const c = await send();
      expect(c.state.nonce).toBe(a.state.nonce);
      const receipt = await l1TxUtils.monitor(c.state);
      expect(receipt.status).toBe('success');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a stacked tx recorded NOT_MINED can still mine behind the retry inside Protect retry window',
    async () => {
      emulator.includePrivateTxs = false;
      const a = await send();
      const b = await send();
      await expectAllTimeOut(a.state, b.state);
      await waitForStatus(a.state, TxUtilsState.NOT_MINED);
      await waitForStatus(b.state, TxUtilsState.NOT_MINED);

      // The relayer wrote off both txs, but the uncancelled stacked tx is still inside Protect's retry window.
      // A fresh send at the freed nonce makes it executable again, and both land: the retry AND the written-off
      // tx. Duplicate-sensitive work is only safe because it reverts on-chain when replayed (sweep guards, Pool
      // skips, executor minPayout) and Protect refuses to land reverting txs -- plain transfers like these mine.
      emulator.includePrivateTxs = true;
      const nonceBefore = await latestNonce();
      const c = await send();
      expect(c.state.nonce).toBe(a.state.nonce);
      await l1TxUtils.monitor(c.state);

      await retryUntil(async () => (await latestNonce()) === nonceBefore + 2, 'stacked tx mined behind retry', 60);
      const receiptB = await l1TxUtils.client.getTransactionReceipt({ hash: b.txHash });
      expect(receiptB.status).toBe('success');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'rejects a zero priority fee tx at submission',
    async () => {
      // The transport wrapper masks the RPC error message ('L1 RPC request failed'), so all the relayer sees is
      // a failed broadcast -- which its submitters already treat as a deferral.
      await expect(
        l1TxUtils.sendTransactionWithGasPrice(
          { to: RECIPIENT, data: '0x', value: 0n },
          { gasLimit: 21_000n },
          {
            maxFeePerGas: 10_000_000_000n,
            maxPriorityFeePerGas: 0n,
          },
        ),
      ).rejects.toThrow();
      expect(emulator.zeroPriorityRejections).toHaveLength(1);
      expect(emulator.pendingPrivateTxCount()).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );
});
