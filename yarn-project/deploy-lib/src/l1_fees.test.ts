import { type Client, createPublicClient, custom } from 'viem';
import { estimateMaxPriorityFeePerGas } from 'viem/actions';
import { mainnet } from 'viem/chains';

import { l1PriorityFeeGweiOverride, l1PriorityFeeWei, withL1PriorityFee } from './l1_fees.js';

const BLOCK = { number: '0x1', baseFeePerGas: '0x3b9aca00', transactions: [] };

function rpcClient(answers: Record<string, unknown>): Client {
  const request = ({ method }: { method: string }) => {
    if (method in answers) {
      return Promise.resolve(answers[method]);
    }
    return Promise.reject(new Error(`${method} not stubbed`));
  };
  return createPublicClient({ chain: withL1PriorityFee(mainnet), transport: custom({ request }) });
}

const QUIET = { ['eth_getBlockByNumber']: BLOCK, ['eth_maxPriorityFeePerGas']: '0x0' };
const BUSY = { ['eth_getBlockByNumber']: BLOCK, ['eth_maxPriorityFeePerGas']: '0x2faf080' };
const NO_TIP_METHOD = { ['eth_getBlockByNumber']: BLOCK, ['eth_gasPrice']: '0x3d090000' };

describe('l1 priority fee floor', () => {
  const saved = process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
  afterEach(() => {
    if (saved === undefined) {
      delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    } else {
      process.env.OXIDE_L1_PRIORITY_FEE_GWEI = saved;
    }
  });

  it('floors a quiet-network estimate at 0.01 gwei', async () => {
    delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    await expect(l1PriorityFeeWei(rpcClient(QUIET))).resolves.toBe(10_000_000n);
  });

  it('returns the estimate when it is above the floor', async () => {
    delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    await expect(l1PriorityFeeWei(rpcClient(BUSY))).resolves.toBe(50_000_000n);
  });

  it('clamps the gas-price fallback when the tip method is missing', async () => {
    delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    await expect(l1PriorityFeeWei(rpcClient(NO_TIP_METHOD))).resolves.toBe(24_000_000n);
  });

  it('returns the floor when every estimate fails', async () => {
    delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    await expect(l1PriorityFeeWei(rpcClient({}))).resolves.toBe(10_000_000n);
  });

  it('honors a decimal gwei override as the floor', async () => {
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = '0.25';
    await expect(l1PriorityFeeWei(rpcClient(QUIET))).resolves.toBe(250_000_000n);
    await expect(l1PriorityFeeWei(rpcClient(BUSY))).resolves.toBe(250_000_000n);
  });

  it('rejects a non-numeric override', async () => {
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = 'fast';
    await expect(l1PriorityFeeWei(rpcClient(QUIET))).rejects.toThrow(/decimal gwei/);
  });

  it('rejects a zero override', async () => {
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = '0';
    await expect(l1PriorityFeeWei(rpcClient(QUIET))).rejects.toThrow(
      'OXIDE_L1_PRIORITY_FEE_GWEI must be greater than zero',
    );
  });

  it('reports no override when the variable is unset or blank', () => {
    delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    expect(l1PriorityFeeGweiOverride()).toBeUndefined();
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = '  ';
    expect(l1PriorityFeeGweiOverride()).toBeUndefined();
  });

  it('reports the trimmed override once it passes the guards', () => {
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = ' 0.05 ';
    expect(l1PriorityFeeGweiOverride()).toBe('0.05');
    process.env.OXIDE_L1_PRIORITY_FEE_GWEI = '0.0';
    expect(() => l1PriorityFeeGweiOverride()).toThrow('OXIDE_L1_PRIORITY_FEE_GWEI must be greater than zero');
  });

  it('applies the floor through the chain that viem estimates with', async () => {
    delete process.env.OXIDE_L1_PRIORITY_FEE_GWEI;
    await expect(estimateMaxPriorityFeePerGas(rpcClient(QUIET))).resolves.toBe(10_000_000n);
    await expect(estimateMaxPriorityFeePerGas(rpcClient(BUSY))).resolves.toBe(50_000_000n);
  });
});
