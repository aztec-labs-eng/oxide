import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';

import {
  ALL_BALANCE,
  PortalDepositAdapterAbi,
  UniswapV3AdapterAbi,
  decodeMultiStepPayload,
  uniswapV3Path,
} from '@oxide/l1-contracts/multi_step_executor.js';

import { describe, expect, it } from '@jest/globals';
import { decodeFunctionData } from 'viem';

import { type BridgeSwapArgs, bridgeSwapAmountIn, buildBridgeSwap } from './bridge_swap.js';

const COMMITMENT = `0x${'ab'.repeat(32)}` as const;

async function swapArgs(): Promise<BridgeSwapArgs> {
  return {
    from: await AztecAddress.random(),
    executor: { address: EthAddress.random(), fee: 10n },
    relayerTip: 20n,
    amount: 1_000n,
    proverTip: 5n,
    recoveryAccount: EthAddress.random(),
    adapters: { uniswapV3: EthAddress.random(), portalDeposit: EthAddress.random() },
    path: { tokens: [EthAddress.random(), EthAddress.random(), EthAddress.random()], fees: [100, 500] },
    destinationPortal: EthAddress.random(),
    recipientCommitment: COMMITMENT,
    minOut: 7n,
  };
}

describe('buildBridgeSwap', () => {
  it('swaps the remainder along the path and deposits all of the output for the commitment', async () => {
    const args = await swapArgs();

    const payload = decodeMultiStepPayload(buildBridgeSwap(args).operation.userPayload);

    expect(payload.remainderRecipient).toBe(args.adapters.uniswapV3.toString());
    expect(payload.transfers).toEqual([]);
    const [swap, deposit] = payload.steps;
    expect(swap.target).toBe(args.adapters.uniswapV3.toString());
    expect(decodeFunctionData({ abi: UniswapV3AdapterAbi, data: swap.data }).args).toEqual([
      uniswapV3Path(
        args.path.tokens.map(t => t.toString()),
        args.path.fees,
      ),
      ALL_BALANCE,
      args.minOut,
      args.adapters.portalDeposit.toString(),
    ]);
    expect(deposit.target).toBe(args.adapters.portalDeposit.toString());
    expect(decodeFunctionData({ abi: PortalDepositAdapterAbi, data: deposit.data }).args).toEqual([
      args.destinationPortal.toString(),
      ALL_BALANCE,
      COMMITMENT,
    ]);
  });

  it('pays the fee transfer before the swap and swaps the rest', async () => {
    const args = await swapArgs();
    const feeTransfer = { amount: 30n, recipient: EthAddress.random().toString() };

    const payload = decodeMultiStepPayload(buildBridgeSwap({ ...args, feeTransfer }).operation.userPayload);

    expect(payload.transfers).toEqual([feeTransfer]);
    expect(bridgeSwapAmountIn({ ...args, feeTransfer })).toBe(1_000n - 5n - 10n - 20n - 30n);
  });

  it('leaves out a zero fee transfer', async () => {
    const args = await swapArgs();
    const feeTransfer = { amount: 0n, recipient: EthAddress.random().toString() };

    const payload = decodeMultiStepPayload(buildBridgeSwap({ ...args, feeTransfer }).operation.userPayload);

    expect(payload.transfers).toEqual([]);
  });

  it('rejects a path that ends in its own input token', async () => {
    const args = await swapArgs();
    const token = EthAddress.random();

    expect(() => buildBridgeSwap({ ...args, path: { tokens: [token, token], fees: [500] } })).toThrow(/another token/);
  });

  it('rejects a zero min-out, a zero commitment, and a tip that leaves nothing to swap', async () => {
    const args = await swapArgs();

    expect(() => buildBridgeSwap({ ...args, minOut: 0n })).toThrow(/minOut/);
    expect(() => buildBridgeSwap({ ...args, recipientCommitment: `0x${'00'.repeat(32)}` })).toThrow(
      /recipientCommitment/,
    );
    expect(() => buildBridgeSwap({ ...args, relayerTip: 985n })).toThrow(/something to swap/);
  });
});
