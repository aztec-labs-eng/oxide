import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import { MAX_DAI_FOR_GAS, SwapRoute, decodeSwapWithdrawalPayload } from '@oxide/l1-contracts/swap_on_withdraw.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';
import { chunkRecoveryData } from '@oxide/oxide-lib/withdrawal_recovery_data.js';

import { describe, expect, it } from '@jest/globals';

import {
  type SwapWithdrawalArgs,
  buildSwapWithdrawal,
  deriveSwapRecoverySalt,
  swapRecoverySaltFields,
} from './swap_executor.js';

const MAX_UINT128 = (1n << 128n) - 1n;

async function swapArgs(): Promise<SwapWithdrawalArgs> {
  return {
    from: await AztecAddress.random(),
    executor: { address: EthAddress.random(), fee: 15n },
    route: SwapRoute.USDC,
    l1Recipient: EthAddress.random(),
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

describe('buildSwapWithdrawal', () => {
  it('withdraws through the executor with the swap in the user payload', async () => {
    const args = await swapArgs();
    const recoverySalt = Fr.random();

    const { operation } = buildSwapWithdrawal({ ...args, daiForGas: 10n, minEthForGas: 3n, recoverySalt });

    expect(operation.kind).toBe('withdraw');
    expect(operation.executor.equals(args.executor.address)).toBe(true);
    expect(operation.amount).toBe(args.amount);
    expect(operation.proverTip).toBe(args.proverTip);
    expect(decodeSwapWithdrawalPayload(operation.userPayload)).toEqual({
      route: SwapRoute.USDC,
      recipient: args.l1Recipient.toChecksumString(),
      daiForGas: 10n,
      minEthForGas: 3n,
      recoveryCommitment: deriveRecoveryCommitment(recoverySalt, args.recoveryAccount).toString(),
      relayerTip: args.relayerTip,
    });
  });

  it('uses a new recovery salt for each build when the caller gives none', async () => {
    const args = await swapArgs();

    const first = buildSwapWithdrawal(args);
    const second = buildSwapWithdrawal(args);

    expect(first.recoverySalt.equals(second.recoverySalt)).toBe(false);
    expect(first.operation.userPayload.equals(second.operation.userPayload)).toBe(false);
  });

  it('fits the finalization data of the largest withdrawal in one recovery chunk', async () => {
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
    expect(chunkRecoveryData({ finalizationData, memo: Buffer.alloc(0) })).toHaveLength(1);
  });

  it('accepts a relayer tip and gas swap equal to the executor amount after the fee', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, relayerTip: 970n, daiForGas: 10n })).not.toThrow();
  });

  it('rejects a relayer tip and gas swap above the executor amount after the fee', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, relayerTip: 971n, daiForGas: 10n })).toThrow(
      /must not exceed amount - proverTip - withdrawalFee \(980\)/,
    );
  });

  it('rejects any relayer tip or gas swap when the fee takes the whole executor amount', async () => {
    const args = await swapArgs();
    const executor = { ...args.executor, fee: 995n };

    expect(() => buildSwapWithdrawal({ ...args, executor, relayerTip: 0n })).not.toThrow();
    expect(() => buildSwapWithdrawal({ ...args, executor, relayerTip: 1n })).toThrow(/withdrawalFee \(0\)/);
  });

  it('rejects the values that make the executor revert', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, l1Recipient: EthAddress.ZERO })).toThrow(/must not be the zero/);
    expect(() => buildSwapWithdrawal({ ...args, daiForGas: MAX_DAI_FOR_GAS + 1n })).toThrow(/MAX_DAI_FOR_GAS/);
    expect(() => buildSwapWithdrawal({ ...args, route: SwapRoute.ETH, daiForGas: 1n })).toThrow(/ETH route/);
  });

  it('rejects minEthForGas without daiForGas, which the executor would ignore', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, minEthForGas: 1n })).toThrow(/minEthForGas must be 0/);
  });

  it('rejects a prover tip that is negative or above the amount', async () => {
    const args = await swapArgs();

    expect(() => buildSwapWithdrawal({ ...args, proverTip: args.amount + 1n })).toThrow(/prover tip exceeds/);
    expect(() => buildSwapWithdrawal({ ...args, proverTip: -1n })).toThrow(/proverTip \(-1\) must not be negative/);
  });
});

describe('deriveSwapRecoverySalt', () => {
  it('derives the same salt again from the recovered withdrawal', async () => {
    const args = await swapArgs();
    const walletSecret = Fr.random();
    const recoverySalt = deriveSwapRecoverySalt(walletSecret, {
      route: args.route,
      recipient: args.l1Recipient,
      daiForGas: 10n,
      minEthForGas: 3n,
      relayerTip: args.relayerTip,
      amount: args.amount,
      proverTip: args.proverTip,
    });

    const { operation } = buildSwapWithdrawal({ ...args, daiForGas: 10n, minEthForGas: 3n, recoverySalt });
    const recovered = finalizationDataOf(args, operation.userPayload);

    expect(deriveSwapRecoverySalt(walletSecret, swapRecoverySaltFields(recovered))).toEqual(recoverySalt);
  });

  it('derives another salt for another secret or another field', async () => {
    const args = await swapArgs();
    const fields = {
      route: args.route,
      recipient: args.l1Recipient,
      daiForGas: 0n,
      minEthForGas: 0n,
      relayerTip: args.relayerTip,
      amount: args.amount,
      proverTip: args.proverTip,
    };
    const walletSecret = Fr.random();
    const salt = deriveSwapRecoverySalt(walletSecret, fields);

    expect(deriveSwapRecoverySalt(Fr.random(), fields).equals(salt)).toBe(false);
    expect(deriveSwapRecoverySalt(walletSecret, { ...fields, amount: fields.amount + 1n }).equals(salt)).toBe(false);
    expect(deriveSwapRecoverySalt(walletSecret, { ...fields, route: SwapRoute.USDT }).equals(salt)).toBe(false);
  });
});
