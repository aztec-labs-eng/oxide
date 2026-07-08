import { type GasPrice, type L1TxRequest, type L1TxState, L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { EthAddress } from '@aztec/foundation/eth-address';
import { sleep } from '@aztec/foundation/sleep';

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Hex } from 'viem';

import type { RunConfig } from './cli/config.js';
import { RELAYER_V1_L1_TX_UTILS_CONFIG, RelayerL1TxUtils, deriveRelayerL1TxUtilsConfig } from './l1_tx_utils.js';

describe('deriveRelayerL1TxUtilsConfig', () => {
  it('disables L1TxUtils speed-up and cancel-by-default for v1 profitability alignment', () => {
    expect(RELAYER_V1_L1_TX_UTILS_CONFIG).toEqual({
      maxSpeedUpAttempts: 0,
      cancelTxOnTimeout: false,
      priorityFeeRetryBumpPercentage: 0,
      stallTimeMs: 0,
    });
  });

  it('maps deposit gas knobs on top of v1 monitoring policy', () => {
    const config = {
      depositSubmission: {
        gasSafetyMultiplier: 1.25,
        maxFeePerGas: 42_000_000_000n,
      },
    } as RunConfig;

    expect(deriveRelayerL1TxUtilsConfig(config)).toEqual({
      ...RELAYER_V1_L1_TX_UTILS_CONFIG,
      gasLimitBufferPercentage: 25,
      maxGwei: 42,
    });
  });

  it('preserves a fractional-gwei fee cap', () => {
    const config = {
      depositSubmission: {
        gasSafetyMultiplier: 1,
        maxFeePerGas: 500_000_000n, // 0.5 gwei; truncation to 0 would disable the L1TxUtils clamp
      },
    } as RunConfig;

    expect(deriveRelayerL1TxUtilsConfig(config).maxGwei).toBe(0.5);
  });
});

describe('RelayerL1TxUtils enqueueSend', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function makeWrapper(): RelayerL1TxUtils {
    const signer = jest.fn(() => Promise.resolve({ r: '0x0' as Hex, s: '0x0' as Hex, v: 27n })) as any;
    return new RelayerL1TxUtils({} as any, EthAddress.random(), signer, undefined, undefined, {}, false, undefined);
  }

  function stubBaseSendTransaction(): { calls: number[]; inFlight: () => number; maxInFlight: () => number } {
    const nonces: number[] = [];
    let chainNonce = 0;
    let inFlight = 0;
    let maxInFlight = 0;

    jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const nonce = chainNonce;
      // Without a pause here, the test passes even if enqueueSend is removed.
      await sleep(0);
      chainNonce = nonce + 1;
      nonces.push(nonce);
      inFlight--;
      return {
        txHash: `0x${nonce.toString(16).padStart(64, '0')}` as Hex,
        state: { nonce } as L1TxState,
      };
    });

    return { calls: nonces, inFlight: () => inFlight, maxInFlight: () => maxInFlight };
  }

  const request: L1TxRequest = { to: '0x0000000000000000000000000000000000000001' as Hex, data: '0x' as Hex };
  const gasPrice: GasPrice = { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n };

  it('serializes concurrent sendTransaction calls so nonces do not collide', async () => {
    const stub = stubBaseSendTransaction();
    const wrapper = makeWrapper();

    const results = await Promise.all([
      wrapper.sendTransaction(request),
      wrapper.sendTransaction(request),
      wrapper.sendTransaction(request),
    ]);

    expect(stub.maxInFlight()).toBe(1);
    expect(results.map(r => r.state.nonce)).toEqual([0, 1, 2]);
    expect(stub.calls).toEqual([0, 1, 2]);
  });

  it('serializes a deposit sendTransaction against a concurrent withdrawal sendTransactionWithGasPrice', async () => {
    // Same shared L1TxUtils instance as `main.ts` wires up: deposits use `sendTransactionWithGasPrice`,
    // withdrawals go through `sendTransaction`. Both must flow through the same queue.
    const stub = stubBaseSendTransaction();
    const wrapper = makeWrapper();

    const results = await Promise.all([
      wrapper.sendTransaction(request),
      wrapper.sendTransactionWithGasPrice(request, undefined, gasPrice),
      wrapper.sendTransaction(request),
      wrapper.sendTransactionWithGasPrice(request, undefined, gasPrice),
    ]);

    expect(stub.maxInFlight()).toBe(1);
    expect(results.map(r => r.state.nonce)).toEqual([0, 1, 2, 3]);
  });

  it('scopes the gas-price override to a single sendTransactionWithGasPrice call', async () => {
    const basePrice: GasPrice = { maxFeePerGas: 99n, maxPriorityFeePerGas: 9n };
    const observed: GasPrice[] = [];

    jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(async function (this: RelayerL1TxUtils) {
      observed.push(await this.getGasPrice());
      return { txHash: '0x1' as Hex, state: { nonce: 0 } as L1TxState };
    });
    // The wrapper falls through to super.getGasPrice() (ReadOnlyL1TxUtils) once the override is
    // cleared; stub it here so it does not hit a real client.
    jest.spyOn(Object.getPrototypeOf(L1TxUtils.prototype), 'getGasPrice').mockResolvedValue(basePrice as never);

    const wrapper = makeWrapper();
    const otherPrice: GasPrice = { maxFeePerGas: 20n, maxPriorityFeePerGas: 2n };

    await Promise.all([
      wrapper.sendTransactionWithGasPrice(request, undefined, gasPrice),
      wrapper.sendTransaction(request),
      wrapper.sendTransactionWithGasPrice(request, undefined, otherPrice),
    ]);

    expect(observed).toEqual([gasPrice, basePrice, otherPrice]);
    expect(await wrapper.getGasPrice()).toBe(basePrice);
  });

  it('does not wedge the queue when a queued send rejects', async () => {
    const spy = jest
      .spyOn(L1TxUtils.prototype, 'sendTransaction')
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ txHash: '0xdead' as Hex, state: { nonce: 0 } as L1TxState });
    const wrapper = makeWrapper();

    const first = wrapper.sendTransaction(request);
    const second = wrapper.sendTransaction(request);

    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toMatchObject({ state: { nonce: 0 } });
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
