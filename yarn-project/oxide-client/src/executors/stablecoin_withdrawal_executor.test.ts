import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';

import { MAINNET_DAI, MAINNET_USDC, MAINNET_USDT } from '@oxide/l1-contracts/deposit_tokens.js';
import {
  StablecoinWithdrawalRoute,
  decodeStablecoinWithdrawalPayload,
  encodeStablecoinWithdrawalPayload,
} from '@oxide/oxide-lib/stablecoin_withdrawal_executor.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { describe, expect, it } from '@jest/globals';
import type { Hex } from 'viem';

import {
  MAX_DAI_FOR_GAS,
  type StablecoinWithdrawalArgs,
  buildStablecoinWithdrawal,
  buildStablecoinWithdrawal,
  readStablecoinWithdrawalFee,
} from './stablecoin_withdrawal_executor.js';

describe('buildStablecoinWithdrawal', () => {
  it('encodes the recipient and relayer tip into the user payload', async () => {
    const recipient = EthAddress.random();
    const executor = EthAddress.random();
    const operation = buildStablecoinWithdrawal({
      from: await AztecAddress.random(),
      executor: { address: executor, fee: 0n },
      recipient,
      relayerTip: 7n,
      amount: 100n,
      proverTip: 3n,
    });
    expect(operation.executor.equals(executor)).toBe(true);
    expect(decodeStablecoinWithdrawalPayload(operation.userPayload)).toEqual({ recipient, relayerTip: 7n });
  });

  it('passes the recovery memo to the operation', async () => {
    const recoveryMemo = Buffer.from('escrow args');
    const operation = buildStablecoinWithdrawal({
      from: await AztecAddress.random(),
      executor: { address: EthAddress.random(), fee: 0n },
      recipient: EthAddress.random(),
      relayerTip: 0n,
      amount: 100n,
      proverTip: 0n,
      recoveryMemo,
    });
    expect(operation.recoveryMemo).toEqual(recoveryMemo);
  });

  it('rejects a zero recipient', async () => {
    const from = await AztecAddress.random();
    expect(() =>
      buildStablecoinWithdrawal({
        from,
        executor: { address: EthAddress.random(), fee: 0n },
        recipient: EthAddress.ZERO,
        relayerTip: 0n,
        amount: 100n,
        proverTip: 0n,
      }),
    ).toThrow(/must not be zero/);
  });

  it('accepts a relayer tip equal to the executor amount', async () => {
    const from = await AztecAddress.random();
    expect(() =>
      buildStablecoinWithdrawal({
        from,
        executor: { address: EthAddress.random(), fee: 0n },
        recipient: EthAddress.random(),
        relayerTip: 90n,
        amount: 100n,
        proverTip: 10n,
      }),
    ).not.toThrow();
  });

  it('rejects a relayer tip more than the executor amount', async () => {
    const from = await AztecAddress.random();
    expect(() =>
      buildStablecoinWithdrawal({
        from,
        executor: { address: EthAddress.random(), fee: 0n },
        recipient: EthAddress.random(),
        relayerTip: 91n,
        amount: 100n,
        proverTip: 10n,
      }),
    ).toThrow(/exceeds the amount after the fee/);
  });

  it('rejects a relayer tip more than the executor amount after the fee', async () => {
    const from = await AztecAddress.random();
    expect(() =>
      buildStablecoinWithdrawal({
        from,
        executor: { address: EthAddress.random(), fee: 5n },
        recipient: EthAddress.random(),
        relayerTip: 86n,
        amount: 100n,
        proverTip: 10n,
      }),
    ).toThrow(/exceeds the amount after the fee/);
  });
});

describe('readStablecoinWithdrawalFee', () => {
  it("reads the executor's FEE", async () => {
    const executor = EthAddress.random();
    const reads: unknown[] = [];
    const client = {
      readContract: (args: unknown) => {
        reads.push(args);
        return Promise.resolve(5n);
      },
    };
    await expect(readStablecoinWithdrawalFee(client as never, executor)).resolves.toBe(5n);
    expect(reads).toEqual([expect.objectContaining({ address: executor.toString(), functionName: 'FEE' })]);
  });
});

describe('buildStablecoinWithdrawal', () => {
  async function args(overrides: Partial<StablecoinWithdrawalArgs> = {}): Promise<StablecoinWithdrawalArgs> {
    return {
      from: await AztecAddress.random(),
      executor: { address: EthAddress.random(), fee: 1n },
      recipient: EthAddress.random(),
      relayerTip: 7n,
      amount: 100n,
      proverTip: 3n,
      outputToken: MAINNET_USDC,
      minOut: 80n,
      recoveryAccount: EthAddress.random(),
      ...overrides,
    };
  }

  it.each([
    ['USDC', MAINNET_USDC, StablecoinWithdrawalRoute.USDC],
    ['USDT', MAINNET_USDT, StablecoinWithdrawalRoute.USDT],
  ])('encodes a %s payout with a commitment that opens to the recovery account', async (_, outputToken, route) => {
    const built = await args({ outputToken });
    const { operation, recoverySalt } = buildStablecoinWithdrawal(built);

    expect(operation.executor.equals(built.executor.address)).toBe(true);
    expect(operation.userPayload).toEqual(
      encodeStablecoinWithdrawalPayload({
        recipient: built.recipient,
        relayerTip: 7n,
        route,
        minOut: 80n,
        recoveryCommitment: deriveRecoveryCommitment(recoverySalt, built.recoveryAccount).toString() as Hex,
        daiForGas: 0n,
      }),
    );
  });

  it('encodes a DAI payout with no minOut', async () => {
    const built = await args({ outputToken: MAINNET_DAI, minOut: undefined });
    const { operation, recoverySalt } = buildStablecoinWithdrawal(built);

    expect(operation.userPayload).toEqual(
      encodeStablecoinWithdrawalPayload({
        recipient: built.recipient,
        relayerTip: 7n,
        route: StablecoinWithdrawalRoute.DAI,
        minOut: 0n,
        recoveryCommitment: deriveRecoveryCommitment(recoverySalt, built.recoveryAccount).toString() as Hex,
        daiForGas: 0n,
      }),
    );
  });

  it('encodes a gas share of up to 50 DAI', async () => {
    expect(MAX_DAI_FOR_GAS).toBe(50n * 10n ** 18n);
    const built = await args({ amount: 1000n * 10n ** 18n, daiForGas: MAX_DAI_FOR_GAS });
    const { operation, recoverySalt } = buildStablecoinWithdrawal(built);

    expect(operation.userPayload).toEqual(
      encodeStablecoinWithdrawalPayload({
        recipient: built.recipient,
        relayerTip: 7n,
        route: StablecoinWithdrawalRoute.USDC,
        minOut: 80n,
        recoveryCommitment: deriveRecoveryCommitment(recoverySalt, built.recoveryAccount).toString() as Hex,
        daiForGas: MAX_DAI_FOR_GAS,
      }),
    );
  });

  it('rejects a gas share above 50 DAI', async () => {
    const built = await args({ amount: 1000n * 10n ** 18n, daiForGas: MAX_DAI_FOR_GAS + 1n });
    expect(() => buildStablecoinWithdrawal(built)).toThrow(/above the executor maximum/);
  });

  it('rejects a relayer tip and gas share above the amount after the fee', async () => {
    const built = await args();
    expect(() => buildStablecoinWithdrawal({ ...built, daiForGas: 89n })).not.toThrow();
    expect(() => buildStablecoinWithdrawal({ ...built, daiForGas: 90n })).toThrow(/exceed the amount after the fee/);
  });

  it('draws a fresh recovery salt for each withdrawal', async () => {
    const built = await args();
    expect(buildStablecoinWithdrawal(built).recoverySalt).not.toEqual(buildStablecoinWithdrawal(built).recoverySalt);
  });

  it('rejects an output token other than DAI, USDC or USDT', async () => {
    const built = await args({ outputToken: EthAddress.random() });
    expect(() => buildStablecoinWithdrawal(built)).toThrow(/only DAI, USDC or USDT/);
  });

  it.each([
    ['USDC', MAINNET_USDC],
    ['USDT', MAINNET_USDT],
  ])('rejects a zero or missing minOut for %s', async (_, outputToken) => {
    for (const minOut of [0n, undefined]) {
      const built = await args({ outputToken, minOut });
      expect(() => buildStablecoinWithdrawal(built)).toThrow(/zero minOut/);
    }
  });

  it('rejects a minOut for DAI, which the executor does not read', async () => {
    const built = await args({ outputToken: MAINNET_DAI, minOut: 1n });
    expect(() => buildStablecoinWithdrawal(built)).toThrow(/does not read minOut/);
  });

  it('rejects a zero recovery account', async () => {
    const built = await args({ recoveryAccount: EthAddress.ZERO });
    expect(() => buildStablecoinWithdrawal(built)).toThrow(/zero recoveryAccount/);
  });
});
