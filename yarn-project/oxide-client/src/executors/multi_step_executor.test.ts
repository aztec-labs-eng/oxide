import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import { decodeMultiStepPayload } from '@oxide/l1-contracts/multi_step_executor.js';

import { describe, expect, it } from '@jest/globals';

import {
  type MultiStepWithdrawalArgs,
  buildMultiStepWithdrawal,
  deriveMultiStepRecoverySalt,
} from './multi_step_executor.js';

async function multiStepArgs(): Promise<MultiStepWithdrawalArgs> {
  return {
    from: await AztecAddress.random(),
    executor: { address: EthAddress.random(), fee: 15n },
    relayerTip: 20n,
    remainderRecipient: EthAddress.random().toChecksumString(),
    transfers: [{ amount: 30n, recipient: EthAddress.random().toChecksumString() }],
    steps: [{ target: EthAddress.random().toChecksumString(), data: '0x1234' }],
    amount: 1_000n,
    proverTip: 5n,
    recoveryAccount: EthAddress.random(),
  };
}

describe('buildMultiStepWithdrawal', () => {
  it('puts the tip, the transfers, the remainder recipient and the calls in the user payload', async () => {
    const args = await multiStepArgs();

    const { operation } = buildMultiStepWithdrawal(args);

    const payload = decodeMultiStepPayload(operation.userPayload);
    expect(payload.relayerTip).toBe(args.relayerTip);
    expect(payload.remainderRecipient).toBe(args.remainderRecipient);
    expect(payload.transfers).toEqual(args.transfers);
    expect(payload.steps).toEqual(args.steps);
  });

  it('derives the recovery salt from the wallet secret', async () => {
    const args = await multiStepArgs();
    const walletSecret = Fr.random();

    const { recoverySalt } = buildMultiStepWithdrawal({ ...args, walletSecret });

    expect(recoverySalt).toEqual(deriveMultiStepRecoverySalt(walletSecret, args));
  });

  it('accepts a tip and transfers equal to the executor amount after the fee', async () => {
    const args = await multiStepArgs();

    expect(() => buildMultiStepWithdrawal({ ...args, relayerTip: 950n })).not.toThrow();
  });

  it('rejects a tip and transfers above the executor amount after the fee', async () => {
    const args = await multiStepArgs();

    expect(() => buildMultiStepWithdrawal({ ...args, relayerTip: 951n })).toThrow(
      /transfers \(981\) must not exceed amount - proverTip - withdrawalFee \(980\)/,
    );
  });
});
