import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MAINNET_DAI, MAINNET_USDC } from '@oxide/l1-contracts/deposit_tokens.js';

import { describe, expect, it, jest } from '@jest/globals';
import { BaseError } from 'viem';

import { quoteStablecoinWithdrawal } from './stablecoin_withdrawal_quote.js';

const EXECUTOR = {
  address: EthAddress.fromString('0x00000000000000000000000000000000000e7ec0'),
  fee: 10n ** 18n,
  asset: MAINNET_DAI,
  subsidy: EthAddress.ZERO,
};
const ARGS = {
  executor: EXECUTOR,
  recipient: EthAddress.fromString('0x000000000000000000000000000000000000d00d'),
  amount: 100n * 10n ** 18n,
  proverTip: 0n,
  relayerTip: 10n ** 18n,
  outputToken: MAINNET_USDC,
};

/** An L1 whose DAI keeps balances at slot 2 and whose simulated `execute` returns `call`. */
const fakeClient = (call: object) => ({
  readContract: jest.fn(({ functionName }: { functionName: string }) =>
    Promise.resolve(functionName === 'PORTAL' ? '0x00000000000000000000000000000000000a11ce' : (1n << 128n) + 2n),
  ),
  simulateBlocks: jest.fn(() => Promise.resolve([{ calls: [call] }])),
});

describe('quoteStablecoinWithdrawal', () => {
  it('refuses an output token that the executor cannot pay, before it reads the chain', async () => {
    const client = fakeClient({ status: 'success', logs: [] });
    const testnet = { ...EXECUTOR, asset: EthAddress.fromString('0x0000000000000000000000000000000000000da1') };
    await expect(quoteStablecoinWithdrawal(client as never, { ...ARGS, executor: testnet })).rejects.toThrow(
      /Only an executor that pays mainnet DAI/,
    );
    expect(client.readContract).not.toHaveBeenCalled();
  });

  it('names the reason when the simulated execute reverts', async () => {
    const error = new BaseError('StablecoinWithdrawalExecutor__InsufficientOutput');
    const client = fakeClient({ status: 'failure', error, logs: [] });
    await expect(quoteStablecoinWithdrawal(client as never, ARGS)).rejects.toThrow(
      /reverts: StablecoinWithdrawalExecutor__InsufficientOutput/,
    );
  });
});
