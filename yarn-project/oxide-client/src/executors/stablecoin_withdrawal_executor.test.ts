import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import { MAINNET_DAI, MAINNET_USDC, MAINNET_USDT } from '@oxide/l1-contracts/deposit_tokens.js';
import {
  decodeStablecoinWithdrawalPayload,
  decodeStablecoinWithdrawalPayload,
} from '@oxide/oxide-lib/stablecoin_withdrawal_executor.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { describe, expect, it } from '@jest/globals';

import {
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
    ['USDC', MAINNET_USDC],
    ['USDT', MAINNET_USDT],
  ])('encodes a %s payout with a commitment that opens to the recovery account', async (_, outputToken) => {
    const built = await args({ outputToken });
    const { operation, recoverySalt } = buildStablecoinWithdrawal(built);

    expect(operation.executor.equals(built.executor.address)).toBe(true);
    expect(decodeStablecoinWithdrawalPayload(operation.userPayload)).toEqual({
      recipient: built.recipient,
      relayerTip: 7n,
      outputToken,
      minOut: 80n,
      recoveryCommitment: deriveRecoveryCommitment(recoverySalt, built.recoveryAccount).toString(),
    });
  });

  it('uses the given recovery salt', async () => {
    const recoverySalt = Fr.random();
    expect(buildStablecoinWithdrawal(await args({ recoverySalt })).recoverySalt).toEqual(recoverySalt);
  });

  it('draws a fresh recovery salt for each withdrawal', async () => {
    const built = await args();
    expect(buildStablecoinWithdrawal(built).recoverySalt).not.toEqual(buildStablecoinWithdrawal(built).recoverySalt);
  });

  it('rejects an output token other than USDC or USDT', async () => {
    for (const outputToken of [MAINNET_DAI, EthAddress.random()]) {
      const built = await args({ outputToken });
      expect(() => buildStablecoinWithdrawal(built)).toThrow(/only USDC or USDT/);
    }
  });

  it('rejects a zero recovery account', async () => {
    const built = await args({ recoveryAccount: EthAddress.ZERO });
    expect(() => buildStablecoinWithdrawal(built)).toThrow(/zero recoveryAccount/);
  });

  it('rejects a relayer tip more than the amount after the fee', async () => {
    const built = await args({ relayerTip: 97n });
    expect(() => buildStablecoinWithdrawal(built)).toThrow(/exceeds the amount after the fee/);
  });
});
