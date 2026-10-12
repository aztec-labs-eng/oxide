import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import { fakeBroadcaster } from '@oxide/oxide-client/withdraw_escrows/test_helpers.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { decodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { describe, expect, it } from '@jest/globals';

import { StakeEscrowRoute, encodeStakeEscrowDeploy, predictStakeEscrowAddressLocally } from './stake_escrow.js';
import { type StakeOnWithdrawArgs, buildStakeOnWithdraw } from './withdraw_escrow.js';

async function stakeArgs(): Promise<StakeOnWithdrawArgs> {
  return {
    broadcaster: fakeBroadcaster(),
    stakeEscrowFactory: EthAddress.random(),
    dai: EthAddress.random(),
    from: await AztecAddress.random(),
    plainWithdrawalExecutor: EthAddress.random(),
    amount: 1_000n,
    withdrawalRelayerTip: 10n,
    proverTip: 5n,
    fpcFundingCut: 0n,
    receiver: EthAddress.random(),
    minShares: 900n,
    recoveryAccount: EthAddress.random(),
    relayerTip: 20n,
  };
}

describe('buildStakeOnWithdraw', () => {
  it('commits the escrow to the receiver, min shares, nonce and recovery salt', async () => {
    const args = await stakeArgs();
    const nonce = Fr.random().toString();
    const recoverySalt = Fr.random();

    const stake = buildStakeOnWithdraw({ ...args, nonce, recoverySalt });

    expect(stake.escrowArgs).toEqual({
      route: StakeEscrowRoute.STAKE,
      receiver: args.receiver.toString(),
      recipientCommitment: `0x${'0'.repeat(64)}`,
      minOut: args.minShares,
      recoveryCommitment: deriveRecoveryCommitment(recoverySalt, args.recoveryAccount).toString(),
      relayerTip: args.relayerTip,
      nonce,
    });
    expect(stake.escrow).toEqual(
      EthAddress.fromString(predictStakeEscrowAddressLocally(args.stakeEscrowFactory.toString(), stake.escrowArgs)),
    );
  });

  it('withdraws to the escrow and broadcasts its deployAndExecute once it holds DAI', async () => {
    const args = await stakeArgs();
    const stake = buildStakeOnWithdraw(args);

    expect(stake.operation.kind).toBe('withdraw');
    if (stake.operation.kind !== 'withdraw') {throw new Error('unreachable');}
    expect(decodePlainWithdrawalPayload(stake.operation.userPayload).recipient.equals(stake.escrow)).toBe(true);

    expect(stake.l1Operation.target).toEqual(args.stakeEscrowFactory);
    expect(stake.l1Operation.payoutToken).toEqual(args.dai);
    expect(`0x${stake.l1Operation.calldata.toString('hex')}`).toBe(encodeStakeEscrowDeploy(stake.escrowArgs));
    expect(stake.l1Operation.condition).toEqual(L1OperationCondition.balance(args.dai, stake.escrow));
  });

  it('gives each build a fresh escrow when no nonce is given', async () => {
    const args = await stakeArgs();
    expect(buildStakeOnWithdraw(args).escrow.equals(buildStakeOnWithdraw(args).escrow)).toBe(false);
  });

  it('rejects a zero receiver and a negative minimum', async () => {
    const args = await stakeArgs();
    expect(() => buildStakeOnWithdraw({ ...args, receiver: EthAddress.ZERO })).toThrow(/receiver/);
    expect(() => buildStakeOnWithdraw({ ...args, minShares: -1n })).toThrow(/minShares/);
  });

  it('rejects a relayer tip the escrow funding cannot cover', async () => {
    const args = await stakeArgs();
    expect(() => buildStakeOnWithdraw({ ...args, relayerTip: 10_000n })).toThrow(/relayerTip/);
  });
});
