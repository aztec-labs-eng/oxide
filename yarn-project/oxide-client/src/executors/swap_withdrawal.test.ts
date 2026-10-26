import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import {
  CurveAdapterAbi,
  MakerPsmAdapterAbi,
  UniswapV3AdapterAbi,
  WethAdapterAbi,
} from '@oxide/l1-contracts/artifacts.js';
import {
  ALL_BALANCE,
  type MultiStepStep,
  decodeMultiStepPayload,
  uniswapV3Path,
} from '@oxide/l1-contracts/multi_step_executor.js';
import { MAX_DAI_FOR_GAS, SwapRoute } from '@oxide/l1-contracts/swap_on_withdraw.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';
import { chunkRecoveryData } from '@oxide/oxide-lib/withdrawal_recovery_data.js';

import { describe, expect, it } from '@jest/globals';
import { type Abi, decodeFunctionData } from 'viem';

import { deriveMultiStepRecoverySalt, multiStepRecoverySaltFields } from './multi_step_executor.js';
import {
  MAINNET_SWAP_MARKETS,
  type SwapWithdrawalArgs,
  buildSwapWithdrawal,
  swapRouteAmountIn,
} from './swap_withdrawal.js';

const MAX_UINT128 = (1n << 128n) - 1n;
const ADAPTERS = {
  curve: EthAddress.fromString(`0x${'c1'.repeat(20)}`),
  makerPsm: EthAddress.fromString(`0x${'c2'.repeat(20)}`),
  uniswapV3: EthAddress.fromString(`0x${'c3'.repeat(20)}`),
  weth: EthAddress.fromString(`0x${'c4'.repeat(20)}`),
};
const MARKETS = MAINNET_SWAP_MARKETS;

async function swapArgs(): Promise<SwapWithdrawalArgs> {
  return {
    from: await AztecAddress.random(),
    executor: { address: EthAddress.random(), fee: 15n },
    markets: MARKETS,
    adapters: ADAPTERS,
    route: SwapRoute.USDC,
    l1Recipient: EthAddress.random(),
    minOut: 1n,
    relayerTip: 20n,
    amount: 1_000n,
    proverTip: 5n,
    recoveryAccount: EthAddress.random(),
  };
}

function finalizationDataOf(args: SwapWithdrawalArgs, userPayload: Buffer): WithdrawalFinalizationData {
  return {
    executor: args.executor.address,
    amount: args.amount,
    proverTip: args.proverTip,
    randomness: Fr.random(),
    withdrawalSignature: { sLo: new Fr(MAX_UINT128), sHi: Fr.ONE, rLo: new Fr(MAX_UINT128), rHi: new Fr(7) },
    userPayload,
  };
}

/** The adapter and function of each step, with its arguments. */
function decodeSteps(steps: MultiStepStep[]) {
  const abis: Record<string, Abi> = {
    [ADAPTERS.curve.toChecksumString()]: CurveAdapterAbi,
    [ADAPTERS.makerPsm.toChecksumString()]: MakerPsmAdapterAbi,
    [ADAPTERS.uniswapV3.toChecksumString()]: UniswapV3AdapterAbi,
    [ADAPTERS.weth.toChecksumString()]: WethAdapterAbi,
  };
  return steps.map(step => {
    const { functionName, args } = decodeFunctionData({ abi: abis[step.target], data: step.data });
    return [step.target, functionName, args];
  });
}

describe('buildSwapWithdrawal', () => {
  it('swaps the DAI to USDC on the PSM, after the gas swap', async () => {
    const args = await swapArgs();
    const recipient = args.l1Recipient.toChecksumString();

    const { operation, recoverySalt } = buildSwapWithdrawal({ ...args, daiForGas: 10n, minEthForGas: 3n });

    expect(operation.kind).toBe('withdraw');
    expect(operation.executor.equals(args.executor.address)).toBe(true);
    const payload = decodeMultiStepPayload(operation.userPayload);
    expect(payload.relayerTip).toBe(args.relayerTip);
    expect(payload.recoveryCommitment).toBe(deriveRecoveryCommitment(recoverySalt, args.recoveryAccount).toString());
    expect(payload.transfers).toEqual([{ amount: 10n, recipient: ADAPTERS.uniswapV3.toChecksumString() }]);
    expect(payload.remainderRecipient).toBe(ADAPTERS.makerPsm.toChecksumString());
    expect(decodeSteps(payload.steps)).toEqual([
      [
        ADAPTERS.uniswapV3.toChecksumString(),
        'uniswapV3ExactIn',
        [
          uniswapV3Path([MARKETS.dai.toString(), MARKETS.weth.toString()], [500]),
          ALL_BALANCE,
          3n,
          ADAPTERS.weth.toChecksumString(),
        ],
      ],
      [ADAPTERS.weth.toChecksumString(), 'unwrapWeth', [ALL_BALANCE, recipient]],
      [
        ADAPTERS.makerPsm.toChecksumString(),
        'psmBuyGem',
        [MARKETS.makerPsm.toChecksumString(), ALL_BALANCE, 1n, recipient],
      ],
    ]);
  });

  it('swaps the DAI to USDT on the 3pool', async () => {
    const args = { ...(await swapArgs()), route: SwapRoute.USDT };

    const payload = decodeMultiStepPayload(buildSwapWithdrawal(args).operation.userPayload);

    expect(payload.transfers).toEqual([]);
    expect(payload.remainderRecipient).toBe(ADAPTERS.curve.toChecksumString());
    expect(decodeSteps(payload.steps)).toEqual([
      [
        ADAPTERS.curve.toChecksumString(),
        'curveExchange',
        [MARKETS.threePool.toChecksumString(), 0n, 2n, ALL_BALANCE, 1n, args.l1Recipient.toChecksumString()],
      ],
    ]);
  });

  it('swaps the DAI to ETH through USDC, and bounds only the whole route', async () => {
    const args = { ...(await swapArgs()), route: SwapRoute.ETH, minOut: 7n };

    const payload = decodeMultiStepPayload(buildSwapWithdrawal(args).operation.userPayload);

    expect(payload.transfers).toEqual([]);
    expect(payload.remainderRecipient).toBe(ADAPTERS.makerPsm.toChecksumString());
    expect(decodeSteps(payload.steps)).toEqual([
      [
        ADAPTERS.makerPsm.toChecksumString(),
        'psmBuyGem',
        [MARKETS.makerPsm.toChecksumString(), ALL_BALANCE, 0n, ADAPTERS.uniswapV3.toChecksumString()],
      ],
      [
        ADAPTERS.uniswapV3.toChecksumString(),
        'uniswapV3ExactIn',
        [
          uniswapV3Path([MARKETS.usdc.toString(), MARKETS.weth.toString()], [500]),
          ALL_BALANCE,
          7n,
          ADAPTERS.weth.toChecksumString(),
        ],
      ],
      [ADAPTERS.weth.toChecksumString(), 'unwrapWeth', [ALL_BALANCE, args.l1Recipient.toChecksumString()]],
    ]);
  });

  it('pays the DAI to the recipient without a swap', async () => {
    const args = { ...(await swapArgs()), route: SwapRoute.DAI, minOut: undefined };

    const payload = decodeMultiStepPayload(buildSwapWithdrawal(args).operation.userPayload);

    expect(payload.transfers).toEqual([]);
    expect(payload.remainderRecipient).toBe(args.l1Recipient.toChecksumString());
    expect(payload.steps).toEqual([]);
  });

  it('uses a new recovery salt for each build when the caller gives no wallet secret', async () => {
    const args = await swapArgs();

    const first = buildSwapWithdrawal(args);
    const second = buildSwapWithdrawal(args);

    expect(first.recoverySalt.equals(second.recoverySalt)).toBe(false);
    expect(first.operation.userPayload.equals(second.operation.userPayload)).toBe(false);
  });

  it('derives the same recovery salt again from the recovered withdrawal', async () => {
    const args = { ...(await swapArgs()), daiForGas: 10n, minEthForGas: 3n };
    const walletSecret = Fr.random();

    const { operation, recoverySalt } = buildSwapWithdrawal({ ...args, walletSecret });
    const recovered = finalizationDataOf(args, operation.userPayload);

    expect(deriveMultiStepRecoverySalt(walletSecret, multiStepRecoverySaltFields(recovered))).toEqual(recoverySalt);
    expect(buildSwapWithdrawal({ ...args, walletSecret: Fr.random() }).recoverySalt.equals(recoverySalt)).toBe(false);
    expect(buildSwapWithdrawal({ ...args, walletSecret, minOut: 2n }).recoverySalt.equals(recoverySalt)).toBe(false);
  });

  it('needs five recovery chunks for a USDC swap with a gas swap', async () => {
    const args = {
      ...(await swapArgs()),
      amount: MAX_UINT128,
      proverTip: MAX_UINT128 / 2n,
      relayerTip: MAX_UINT128 / 4n,
      daiForGas: MAX_DAI_FOR_GAS,
      minEthForGas: MAX_UINT128,
    };

    const { operation } = buildSwapWithdrawal(args);

    const finalizationData = finalizationDataOf(args, operation.userPayload);
    expect(chunkRecoveryData({ finalizationData, memo: Buffer.alloc(0) })).toHaveLength(5);
  });

  it('gives the DAI that the route swaps', async () => {
    const args = await swapArgs();

    expect(swapRouteAmountIn({ ...args, daiForGas: 10n })).toBe(1_000n - 5n - 15n - 20n - 10n);
  });

  it('accepts a relayer tip and gas swap that leave DAI for the route', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, relayerTip: 969n, daiForGas: 10n })).not.toThrow();
  });

  it('rejects a relayer tip and gas swap that leave no DAI for the route', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, relayerTip: 970n, daiForGas: 10n })).toThrow(/route gets DAI/);
  });

  it('rejects a withdrawal that the fee takes whole', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, executor: { ...args.executor, fee: 995n } })).toThrow(
      /not above the fee/,
    );
  });

  it('rejects the values that make the executor revert', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, l1Recipient: EthAddress.ZERO })).toThrow(/must not be the zero/);
    expect(() => buildSwapWithdrawal({ ...args, daiForGas: MAX_DAI_FOR_GAS + 1n })).toThrow(/MAX_DAI_FOR_GAS/);
    expect(() => buildSwapWithdrawal({ ...args, route: SwapRoute.ETH, daiForGas: 1n })).toThrow(/ETH route/);
  });

  it('rejects a route without its minimum output', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, minOut: undefined })).toThrow(/minOut must be given/);
    expect(() => buildSwapWithdrawal({ ...args, route: SwapRoute.DAI })).toThrow(/minOut must be given/);
    expect(() => buildSwapWithdrawal({ ...args, minOut: -1n })).toThrow(/must not be negative/);
  });

  it('rejects minEthForGas without daiForGas, which no swap would check', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, minEthForGas: 1n })).toThrow(/minEthForGas must be 0/);
  });

  it('rejects a tip that is negative, or a prover tip above the amount', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, proverTip: args.amount + 1n })).toThrow(/prover tip exceeds/);
    expect(() => buildSwapWithdrawal({ ...args, proverTip: -1n })).toThrow(/proverTip \(-1\) must not be negative/);
    expect(() => buildSwapWithdrawal({ ...args, relayerTip: -1n })).toThrow(/relayerTip \(-1\) must not be negative/);
  });
});
