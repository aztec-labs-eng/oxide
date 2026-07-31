import { createExtendedL1Client } from '@aztec/ethereum/client';
import { TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import { retryUntil } from '@aztec/foundation/retry';

import { type QueuedL1TxUtils, createQueuedL1TxUtils } from '@atlatl/atlatl-js/queued_l1_tx_utils.js';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Hex, createPublicClient, encodeFunctionData, http } from 'viem';
import { mainnet } from 'viem/chains';

import type { RunConfig } from './cli/config.js';
import { deriveRelayerL1TxUtilsConfig } from './l1_tx_utils_config.js';

/**
 * OX-938 live probe: the relayer's production L1 submission stack against the real Flashbots Protect endpoint.
 * Confirms on the real service what FlashbotsProtectEmulator only models: a normal tx confirms, a reverting tx is
 * never included, private pending txs stay invisible to nonce reads, and a timeout cancellation is honored for free.
 *
 * Protect serves only a whitelist of RPC methods. Nonce, fee, estimate and receipt reads work, but `eth_call` is
 * rejected outright ("rpc method is not whitelisted") and `eth_getBalance` / `eth_getCode` hang until a 504. Balance
 * assertions therefore go through a separate public read client, which is the same split an operator needs.
 *
 * Opt-in only -- spends real funds (~0.0002 ETH; the reverting tx is free since it never lands) and takes several
 * minutes of real block time:
 *
 *   FLASHBOTS_LIVE=1 yarn jest src/flashbots_live.test.ts
 *
 * Reads the funded key from FLASHBOTS_LIVE_KEY_FILE (default ~/.oxide/flashbots-live-test.key). Protect on Sepolia
 * does not include private txs at all, so point this at mainnet.
 */
const RPC_URL = process.env.FLASHBOTS_LIVE_RPC ?? 'https://rpc.flashbots.net/fast';
const READ_RPC_URL = process.env.FLASHBOTS_LIVE_READ_RPC ?? 'https://ethereum-rpc.publicnode.com';
const KEY_FILE = process.env.FLASHBOTS_LIVE_KEY_FILE ?? path.join(os.homedir(), '.oxide/flashbots-live-test.key');
/** Canonical mainnet WETH; `withdraw` above the (zero) deposited balance is a guaranteed revert. */
const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const LIVE_TEST_TIMEOUT_MS = 10 * 60 * 1000;
/** Enough for several 21k txs at mainnet gas, so the probe cannot half-run out of funds. */
const MIN_BALANCE_WEI = 2_000_000_000_000_000n;

const maybeDescribe = process.env.FLASHBOTS_LIVE ? describe : describe.skip;

maybeDescribe('relayer L1 submission via the real Flashbots Protect RPC', () => {
  let l1TxUtils: QueuedL1TxUtils;
  let account: Hex;

  const readClient = createPublicClient({ chain: mainnet, transport: http(READ_RPC_URL) });

  // Nonce reads deliberately go through Protect: whether a privately pending tx shows up in them is the thing
  // under test. Balances cannot, so they come from the public node.
  const latestNonce = () => l1TxUtils.client.getTransactionCount({ address: account, blockTag: 'latest' });
  const pendingNonce = () => l1TxUtils.client.getTransactionCount({ address: account, blockTag: 'pending' });
  const balance = () => readClient.getBalance({ address: account });

  /** Market gas price with the priority fee floored at 1 gwei: Protect rejects zero priority fees. */
  const gasPrice = async () => {
    const market = await l1TxUtils.getGasPrice();
    return {
      maxPriorityFeePerGas: market.maxPriorityFeePerGas > 1_000_000_000n ? market.maxPriorityFeePerGas : 1_000_000_000n,
      maxFeePerGas: market.maxFeePerGas > 2_000_000_000n ? market.maxFeePerGas + 1_000_000_000n : 3_000_000_000n,
    };
  };

  beforeAll(async () => {
    const key = readFileSync(KEY_FILE, 'utf8').trim() as Hex;
    // The production wiring from runRelayer, pointed at Flashbots Protect instead of a public node.
    l1TxUtils = createQueuedL1TxUtils(
      createExtendedL1Client([RPC_URL], key, mainnet),
      undefined,
      deriveRelayerL1TxUtilsConfig({
        gasSafetyMultiplier: 1.2,
        maxFeePerGas: 100_000_000_000n,
        l1TxTimeoutMs: 60_000,
        l1MinPriorityFeePerGasGwei: 0,
        l1CancelTxOnTimeout: true,
      } as RunConfig),
    );
    account = l1TxUtils.getSenderAddress().toString() as Hex;
    const funds = await balance();
    console.log(`live probe account ${account} balance ${funds} wei, starting nonce ${await latestNonce()}`);
    expect(funds).toBeGreaterThan(MIN_BALANCE_WEI);
  }, 60_000);

  afterAll(async () => {
    await l1TxUtils?.waitMonitoringStopped(30);
  }, 60_000);

  it(
    'confirms a normal tx end to end',
    async () => {
      const startBlock = await l1TxUtils.client.getBlockNumber();
      const { receipt } = await l1TxUtils.sendAndMonitorTransactionWithGasPrice(
        { to: `0x${'99'.repeat(20)}`, data: '0x', value: 0n },
        { gasLimit: 21_000n },
        await gasPrice(),
      );
      // Blocks-to-inclusion is the number that decides whether the shipped 60s (5 block) timeout can cancel
      // healthy work before Protect's own retry window has had a chance to land it.
      console.log(`included in block ${receipt.blockNumber} (+${receipt.blockNumber - startBlock} blocks)`);
      expect(receipt.status).toBe('success');
    },
    LIVE_TEST_TIMEOUT_MS,
  );

  it(
    'never lands a reverting tx, hides it from nonce reads, and cancels it for free on relayer timeout',
    async () => {
      const nonceBefore = await latestNonce();
      const balanceBefore = await balance();

      // Reverts on-chain (withdrawing WETH we never deposited), so builders will never include it. The explicit
      // gasLimit skips estimation, which would surface the revert at submission time -- mirroring a relayer that
      // simulated successfully but lost the race before inclusion.
      const revertCall = encodeFunctionData({
        abi: [{ type: 'function', name: 'withdraw', inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] }],
        functionName: 'withdraw',
        args: [1n << 255n],
      });
      const { txHash, state } = await l1TxUtils.sendTransactionWithGasPrice(
        { to: WETH, data: revertCall, value: 0n },
        { gasLimit: 60_000n },
        await gasPrice(),
      );
      console.log(`sent reverting tx ${txHash} at nonce ${state.nonce}`);

      // Nonce visibility while privately pending: documents whether Protect's proxied reads expose the tx. The
      // emulator assumes they do not (pending == latest); a failure here means that assumption is wrong.
      const pendingDuring = await pendingNonce();
      console.log(`while pending: latest=${await latestNonce()} pending=${pendingDuring}`);
      expect(pendingDuring).toBe(nonceBefore);

      // Relayer timeout (60s) fires the cancellation; Protect honors it and the monitor records NOT_MINED once
      // the nonce has stayed unseen past txUnseenConsideredDroppedMs.
      await expect(l1TxUtils.monitor(state)).rejects.toThrow(/timed out/);
      await retryUntil(
        () => Promise.resolve(state.status === TxUtilsState.NOT_MINED),
        'reverting tx written off as NOT_MINED',
        LIVE_TEST_TIMEOUT_MS / 1000 - 120,
        5,
      );

      // Nothing landed: nonce unconsumed and not a wei spent, on the original or the cancellation.
      expect(await latestNonce()).toBe(nonceBefore);
      expect(await balance()).toBe(balanceBefore);

      // Informational: the status API reports the retry window Protect actually applied (`maxBlockNumber`), which
      // is what an operator's timeout has to outlast.
      const status = await fetch(`https://protect.flashbots.net/tx/${txHash}`).then(
        res => res.json(),
        err => `status API unavailable: ${err}`,
      );
      console.log('protect status API:', JSON.stringify(status));
    },
    LIVE_TEST_TIMEOUT_MS,
  );
});
