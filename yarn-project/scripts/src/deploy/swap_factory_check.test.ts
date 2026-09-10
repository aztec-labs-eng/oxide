import {
  SwapEscrowAbi,
  SwapEscrowFactoryAbi,
  predictSwapEscrowAddressLocally,
} from '@oxide/l1-contracts/swap_on_withdraw.js';

import { describe, expect, it } from '@jest/globals';
import {
  type Address,
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  getContractAddress,
  zeroAddress,
} from 'viem';

import { assertSwapFactoryCompatible } from './swap_factory_check.js';

const factory = '0x0000000000000000000000000000000000000011';
const token = '0x0000000000000000000000000000000000000022';
const implementation = getContractAddress({ from: factory, nonce: 1n });
const dependency = '0x0000000000000000000000000000000000000033';

function client(
  options: { missingFeed?: boolean; token?: Address; prediction?: Address; noCode?: boolean; owner?: Address } = {},
) {
  return createPublicClient({
    transport: custom(
      {
        request({ method, params }) {
          return Promise.resolve().then(() => {
            if (method === 'eth_getCode') {
              return options.noCode ? '0x' : '0x6000';
            }
            if (method !== 'eth_call') {
              throw new Error(`Unexpected RPC: ${method}`);
            }
            const [{ to, data }] = params;
            if (to.toLowerCase() === factory) {
              const call = decodeFunctionData({ abi: SwapEscrowFactoryAbi, data });
              if (call.functionName === 'predictEscrowAddress') {
                return encodeFunctionResult({
                  abi: SwapEscrowFactoryAbi,
                  functionName: 'predictEscrowAddress',
                  result: options.prediction ?? predictSwapEscrowAddressLocally(factory, call.args[0]),
                });
              }
              return encodeFunctionResult({
                abi: SwapEscrowFactoryAbi,
                functionName: call.functionName as 'IMPLEMENTATION' | 'DAI',
                result: call.functionName === 'IMPLEMENTATION' ? implementation : (options.token ?? token),
              });
            }
            const call = decodeFunctionData({ abi: SwapEscrowAbi, data });
            if (call.functionName === 'ETH_USD_FEED' && options.missingFeed) {
              throw new Error('execution reverted');
            }
            const result =
              call.functionName === 'FACTORY'
                ? (options.owner ?? factory)
                : call.functionName === 'DAI'
                  ? (options.token ?? token)
                  : dependency;
            return encodeFunctionResult({
              abi: SwapEscrowAbi,
              functionName: call.functionName as
                | 'FACTORY'
                | 'DAI'
                | 'ETH_USD_FEED'
                | 'THREE_POOL'
                | 'USDC'
                | 'USDT'
                | 'WETH'
                | 'UNISWAP_UNIVERSAL_ROUTER',
              result,
            });
          });
        },
      },
      { retryCount: 0 },
    ),
  });
}

describe('assertSwapFactoryCompatible', () => {
  it('accepts the current getter and escrow argument interfaces', async () => {
    await expect(assertSwapFactoryCompatible(client(), factory, token)).resolves.toBeUndefined();
  });

  it('rejects the production regression: an implementation without ETH_USD_FEED', async () => {
    await expect(assertSwapFactoryCompatible(client({ missingFeed: true }), factory, token)).rejects.toThrow(
      /swap.*factory.*incompatible/i,
    );
  });

  it('rejects a factory for a different input token', async () => {
    await expect(assertSwapFactoryCompatible(client({ token: dependency }), factory, token)).rejects.toThrow(/DAI/);
  });

  it('rejects an implementation bound to another factory', async () => {
    await expect(assertSwapFactoryCompatible(client({ owner: dependency }), factory, token)).rejects.toThrow(/FACTORY/);
  });

  it('rejects an incompatible clone address calculation', async () => {
    await expect(assertSwapFactoryCompatible(client({ prediction: dependency }), factory, token)).rejects.toThrow(
      /predict/,
    );
  });

  it('rejects missing code and the zero factory', async () => {
    await expect(assertSwapFactoryCompatible(client({ noCode: true }), factory, token)).rejects.toThrow(/code/);
    await expect(assertSwapFactoryCompatible(client(), zeroAddress, token)).rejects.toThrow(/zero/i);
  });
});
