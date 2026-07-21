import { type GasPrice, type L1TxRequest, type L1TxState, L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { EthAddress } from '@aztec/foundation/eth-address';
import { sleep } from '@aztec/foundation/sleep';

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Hex } from 'viem';

import { QueuedL1TxUtils } from './queued_l1_tx_utils.js';

describe('QueuedL1TxUtils enqueueSend', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function makeWrapper(): QueuedL1TxUtils {
    const signer = jest.fn(() => Promise.resolve({ r: '0x0' as Hex, s: '0x0' as Hex, v: 27n })) as any;
    return new QueuedL1TxUtils({} as any, EthAddress.random(), signer, undefined, undefined, {}, false, undefined);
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

  it('serializes a plain sendTransaction against a concurrent sendTransactionWithGasPrice', async () => {
    // Callers sharing one signer (e.g. deposit sweeps and withdrawal batches) must flow through the same queue.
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

    jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(async function (this: QueuedL1TxUtils) {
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

  it('does not leak an in-flight pinned price to concurrent getGasPrice callers (e.g. timeout cancellations)', async () => {
    const basePrice: GasPrice = { maxFeePerGas: 99n, maxPriorityFeePerGas: 9n };
    let releaseSend: () => void;
    const sendGate = new Promise<void>(resolve => (releaseSend = resolve));
    const observedInSend: GasPrice[] = [];

    jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(async function (this: QueuedL1TxUtils) {
      observedInSend.push(await this.getGasPrice());
      await sendGate;
      return { txHash: '0x1' as Hex, state: { nonce: 0 } as L1TxState };
    });
    jest.spyOn(Object.getPrototypeOf(L1TxUtils.prototype), 'getGasPrice').mockResolvedValue(basePrice as never);

    const wrapper = makeWrapper();
    const sendPromise = wrapper.sendTransactionWithGasPrice(request, undefined, gasPrice);
    await sleep(0); // let the queued send start and read its pinned price

    // A cancellation repricing a different stuck tx must see the market price, not this send's pin.
    await expect(wrapper.getGasPrice(undefined, false, 1, basePrice)).resolves.toBe(basePrice);

    releaseSend!();
    await sendPromise;
    expect(observedInSend).toEqual([gasPrice]);
  });

  it('sendAndMonitorTransactionWithGasPrice pins the price for send, then monitors to completion', async () => {
    const receipt = { status: 'success' } as any;
    const monitorSpy = jest.spyOn(L1TxUtils.prototype, 'monitorTransaction' as any).mockResolvedValue(receipt as never);
    const observed: GasPrice[] = [];
    jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(async function (this: QueuedL1TxUtils) {
      observed.push(await this.getGasPrice());
      return { txHash: '0xabc' as Hex, state: { nonce: 0 } as L1TxState };
    });
    const wrapper = makeWrapper();

    const result = await wrapper.sendAndMonitorTransactionWithGasPrice(request, undefined, gasPrice);

    expect(observed).toEqual([gasPrice]);
    expect(monitorSpy).toHaveBeenCalledWith({ nonce: 0 });
    expect(result).toEqual({ receipt, state: { nonce: 0 } });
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
