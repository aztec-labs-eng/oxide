import { type GasPrice, type L1TxRequest, type L1TxState, L1TxUtils, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import { TimeoutError } from '@aztec/foundation/error';
import { EthAddress } from '@aztec/foundation/eth-address';
import { sleep } from '@aztec/foundation/sleep';

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Hex, TransactionReceipt } from 'viem';

import { QueuedL1TxUtils } from './queued_l1_tx_utils.js';

describe('QueuedL1TxUtils enqueueSend', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const receipt = { status: 'success' } as unknown as TransactionReceipt;

  function makeWrapper(store?: unknown): QueuedL1TxUtils {
    const signer = jest.fn(() => Promise.resolve({ r: '0x0' as Hex, s: '0x0' as Hex, v: 27n })) as any;
    return new QueuedL1TxUtils({} as any, EthAddress.random(), signer, undefined, undefined, {}, false, store as any);
  }

  /** The queue advances only when the sent tx is terminal, so every send stub needs a monitor stub as well. */
  function stubBaseMonitorTransaction() {
    return jest.spyOn(L1TxUtils.prototype, 'monitorTransaction' as any).mockResolvedValue(receipt as never);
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
        state: { nonce, status: TxUtilsState.SENT } as L1TxState,
      };
    });

    return { calls: nonces, inFlight: () => inFlight, maxInFlight: () => maxInFlight };
  }

  const request: L1TxRequest = { to: '0x0000000000000000000000000000000000000001' as Hex, data: '0x' as Hex };
  const gasPrice: GasPrice = { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n };

  it('serializes concurrent sendTransaction calls so nonces do not collide', async () => {
    const stub = stubBaseSendTransaction();
    stubBaseMonitorTransaction();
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
    stubBaseMonitorTransaction();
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

  it('holds the next broadcast until the previous tx reaches a terminal state', async () => {
    let releaseMonitor: (r: TransactionReceipt) => void;
    const monitorGate = new Promise<TransactionReceipt>(resolve => (releaseMonitor = resolve));
    const sendSpy = jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(() =>
      Promise.resolve({
        txHash: '0x1' as Hex,
        state: { nonce: 0, status: TxUtilsState.SENT } as L1TxState,
      }),
    );
    jest.spyOn(L1TxUtils.prototype, 'monitorTransaction' as any).mockReturnValue(monitorGate as never);
    const wrapper = makeWrapper();

    // The first send resolves at broadcast while its tx is still in flight.
    await wrapper.sendTransaction(request);
    const second = wrapper.sendTransaction(request);
    await sleep(0);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    releaseMonitor!(receipt);
    await second;
    expect(sendSpy).toHaveBeenCalledTimes(2);
  });

  it('advances the queue when monitoring rejects (an expired tx is the normal drop outcome)', async () => {
    let rejectMonitor: (err: Error) => void;
    const monitorGate = new Promise<TransactionReceipt>((_, reject) => (rejectMonitor = reject));
    const sendSpy = jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(() =>
      Promise.resolve({
        txHash: '0x1' as Hex,
        state: { nonce: 0, status: TxUtilsState.SENT } as L1TxState,
      }),
    );
    jest
      .spyOn(L1TxUtils.prototype, 'monitorTransaction' as any)
      .mockReturnValueOnce(monitorGate as never)
      .mockResolvedValue(receipt as never);
    const wrapper = makeWrapper();

    const first = await wrapper.sendTransaction(request);
    const second = wrapper.sendTransaction(request);
    await sleep(0);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    rejectMonitor!(new TimeoutError('expired'));
    // The caller observes the expiry through `settled`; the queue still advances.
    await expect(first.settled).rejects.toThrow(TimeoutError);
    await expect(second).resolves.toBeDefined();
    expect(sendSpy).toHaveBeenCalledTimes(2);
  });

  it('memoizes monitoring so every consumer joins the single loop of a state', async () => {
    let releaseMonitor: (r: TransactionReceipt) => void;
    const monitorGate = new Promise<TransactionReceipt>(resolve => (releaseMonitor = resolve));
    jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(() =>
      Promise.resolve({
        txHash: '0x1' as Hex,
        state: { nonce: 0, status: TxUtilsState.SENT } as L1TxState,
      }),
    );
    const monitorSpy = jest
      .spyOn(L1TxUtils.prototype, 'monitorTransaction' as any)
      .mockReturnValue(monitorGate as never);
    const wrapper = makeWrapper();

    const { state, settled } = await wrapper.sendTransaction(request);
    // A later internal join (rehydration, another send path) returns the same promise the send handed out.
    const joined = (wrapper as any).monitorTransaction(state);
    expect(joined).toBe(settled);
    // One base loop total: the queue starts it, `settled` and the join share it.
    expect(monitorSpy).toHaveBeenCalledTimes(1);

    releaseMonitor!(receipt);
    await expect(settled).resolves.toBe(receipt);
  });

  it('short-circuits monitoring of an already terminal state', async () => {
    const monitorSpy = stubBaseMonitorTransaction();
    const wrapper = makeWrapper();

    const mined = { nonce: 0, status: TxUtilsState.MINED, receipt } as unknown as L1TxState;
    await expect((wrapper as any).monitorTransaction(mined)).resolves.toBe(receipt);

    const expired = { nonce: 1, status: TxUtilsState.NOT_MINED } as L1TxState;
    await expect((wrapper as any).monitorTransaction(expired)).rejects.toThrow(TimeoutError);

    expect(monitorSpy).not.toHaveBeenCalled();
  });

  it('never sends a cancellation; it only records the tx as not mined', async () => {
    // The client is an empty object: any attempt to broadcast a cancellation would throw here.
    const wrapper = makeWrapper();
    const state = { nonce: 0, status: TxUtilsState.SENT, txHashes: ['0x1' as Hex] } as L1TxState;

    await (wrapper as any).attemptTxCancellation(state);

    expect(state.status).toBe(TxUtilsState.NOT_MINED);
  });

  it('holds the first fresh send until rehydrated in-flight txs settle', async () => {
    let releaseMonitor: (r: TransactionReceipt) => void;
    const monitorGate = new Promise<TransactionReceipt>(resolve => (releaseMonitor = resolve));
    jest.spyOn(L1TxUtils.prototype, 'monitorTransaction' as any).mockReturnValue(monitorGate as never);
    const rehydrated = { id: 1, nonce: 0, status: TxUtilsState.SENT, txHashes: ['0x1' as Hex] } as L1TxState;
    const store = { loadStates: jest.fn(() => Promise.resolve([rehydrated])) };
    const wrapper = makeWrapper(store);

    await wrapper.loadStateAndResumeMonitoring();

    const sendSpy = jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(() =>
      Promise.resolve({
        txHash: '0x2' as Hex,
        state: { nonce: 0, status: TxUtilsState.SENT } as L1TxState,
      }),
    );
    const send = wrapper.sendTransaction(request);
    await sleep(0);
    expect(sendSpy).not.toHaveBeenCalled();

    releaseMonitor!(receipt);
    await send;
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it('scopes the gas-price override to a single sendTransactionWithGasPrice call', async () => {
    const basePrice: GasPrice = { maxFeePerGas: 99n, maxPriorityFeePerGas: 9n };
    const observed: GasPrice[] = [];

    jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(async function (this: QueuedL1TxUtils) {
      observed.push(await this.getGasPrice());
      return { txHash: '0x1' as Hex, state: { nonce: 0, status: TxUtilsState.SENT } as L1TxState };
    });
    stubBaseMonitorTransaction();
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

  it('does not leak an in-flight pinned price to concurrent repricing calls', async () => {
    const basePrice: GasPrice = { maxFeePerGas: 99n, maxPriorityFeePerGas: 9n };
    let releaseSend: () => void;
    const sendGate = new Promise<void>(resolve => (releaseSend = resolve));
    const observedInSend: GasPrice[] = [];

    jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(async function (this: QueuedL1TxUtils) {
      observedInSend.push(await this.getGasPrice());
      await sendGate;
      return { txHash: '0x1' as Hex, state: { nonce: 0, status: TxUtilsState.SENT } as L1TxState };
    });
    stubBaseMonitorTransaction();
    jest.spyOn(Object.getPrototypeOf(L1TxUtils.prototype), 'getGasPrice').mockResolvedValue(basePrice as never);

    const wrapper = makeWrapper();
    const sendPromise = wrapper.sendTransactionWithGasPrice(request, undefined, gasPrice);
    await sleep(0); // let the queued send start and read its pinned price

    // A speed-up repricing call (attempt > 0) must see the market price, not this send's pin.
    await expect(wrapper.getGasPrice(undefined, false, 1, basePrice)).resolves.toBe(basePrice);

    releaseSend!();
    await sendPromise;
    expect(observedInSend).toEqual([gasPrice]);
  });

  it('pins the price for the send and resolves the receipt through settled', async () => {
    const monitorSpy = stubBaseMonitorTransaction();
    const observed: GasPrice[] = [];
    const state = { nonce: 0, status: TxUtilsState.SENT } as L1TxState;
    jest.spyOn(L1TxUtils.prototype, 'sendTransaction').mockImplementation(async function (this: QueuedL1TxUtils) {
      observed.push(await this.getGasPrice());
      return { txHash: '0xabc' as Hex, state };
    });
    const wrapper = makeWrapper();

    const sent = await wrapper.sendTransactionWithGasPrice(request, undefined, gasPrice);

    expect(observed).toEqual([gasPrice]);
    expect(monitorSpy).toHaveBeenCalledTimes(1);
    expect(monitorSpy).toHaveBeenCalledWith(state);
    expect(sent.state).toBe(state);
    await expect(sent.settled).resolves.toBe(receipt);
  });

  it('does not wedge the queue when a queued send rejects', async () => {
    const spy = jest
      .spyOn(L1TxUtils.prototype, 'sendTransaction')
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ txHash: '0xdead' as Hex, state: { nonce: 0, status: TxUtilsState.SENT } as L1TxState });
    stubBaseMonitorTransaction();
    const wrapper = makeWrapper();

    const first = wrapper.sendTransaction(request);
    const second = wrapper.sendTransaction(request);

    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toMatchObject({ state: { nonce: 0 } });
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
