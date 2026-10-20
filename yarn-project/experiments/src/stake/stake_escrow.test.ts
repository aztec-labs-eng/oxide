import { describe, expect, it } from '@jest/globals';
import { decodeFunctionData } from 'viem';

import {
  type PackedUserOperation,
  StakeEscrowFactoryAbi,
  StakeEscrowRoute,
  encodeConfirmLeg,
  encodeRegisterFinish,
  encodeRunWithUserOp,
  encodeStakeEscrowDeploy,
  finishEscrowArgs,
  paidCallEscrowArgs,
  predictStakeEscrowAddressLocally,
  stakeEscrowArgs,
  unstakeEscrowArgs,
} from './stake_escrow.js';

const RECOVERY = `0x${'0'.repeat(61)}abc` as const;
const NONCE = `0x${'0'.repeat(62)}42` as const;
const ACCOUNT = '0x2222222222222222222222222222222222222222' as const;
const COMMITMENT = `0x${'0'.repeat(63)}9` as const;

function userOp(sender: `0x${string}`): PackedUserOperation {
  return {
    sender,
    nonce: 0n,
    initCode: '0x',
    callData: '0x',
    accountGasLimits: `0x${'0'.repeat(64)}`,
    preVerificationGas: 0n,
    gasFees: `0x${'0'.repeat(64)}`,
    paymasterAndData: '0x',
    signature: '0x',
  };
}

describe('stake escrow encoding', () => {
  it('predicts the same escrow address as StakeEscrowFactory.predictEscrowAddress', () => {
    // Vector from StakeEscrowVectorTest in l1-contracts/test/periphery/experiments/stake.
    const args = stakeEscrowArgs({
      receiver: '0x1111111111111111111111111111111111111111',
      minShares: 123n,
      recoveryCommitment: RECOVERY,
      relayerTip: 7n,
      nonce: NONCE,
    });
    expect(predictStakeEscrowAddressLocally('0x1d1499e622D69689cdf9004d05Ec547d650Ff211', args)).toBe(
      '0x22B498e3bcc84fA5206311fF18e3A7D35D0B08d4',
    );
  });

  it('encodes deployAndExecute with the args in struct order', () => {
    const args = stakeEscrowArgs({
      receiver: '0x1111111111111111111111111111111111111111',
      minShares: 5n,
      recoveryCommitment: RECOVERY,
      relayerTip: 1n,
      nonce: NONCE,
    });
    const decoded = decodeFunctionData({ abi: StakeEscrowFactoryAbi, data: encodeStakeEscrowDeploy(args) });
    expect(decoded.functionName).toBe('deployAndExecute');
    expect(decoded.args[0]).toMatchObject({ route: StakeEscrowRoute.STAKE, minOut: 5n, relayerTip: 1n, nonce: NONCE });
  });

  it('builds unstake args with a commitment and the staking account as receiver', () => {
    const args = unstakeEscrowArgs({
      receiver: ACCOUNT,
      recipientCommitment: COMMITMENT,
      minDai: 10n,
      recoveryCommitment: RECOVERY,
      relayerTip: 0n,
      nonce: NONCE,
    });
    expect(args.route).toBe(StakeEscrowRoute.UNSTAKE);
    expect(args.receiver).toBe(ACCOUNT);
    expect(() => encodeStakeEscrowDeploy({ ...args, receiver: `0x${'0'.repeat(40)}` })).toThrow(/staking account/);
  });

  it('runs an unstake or paid call only with a UserOp of its staking account', () => {
    const unstake = unstakeEscrowArgs({
      receiver: ACCOUNT,
      recipientCommitment: COMMITMENT,
      minDai: 10n,
      recoveryCommitment: RECOVERY,
      relayerTip: 3n,
      nonce: NONCE,
    });
    const decoded = decodeFunctionData({
      abi: StakeEscrowFactoryAbi,
      data: encodeRunWithUserOp(userOp(ACCOUNT), unstake),
    });
    expect(decoded.functionName).toBe('runWithUserOp');
    expect(() => encodeRunWithUserOp(userOp('0x3333333333333333333333333333333333333333'), unstake)).toThrow(
      /not the escrow's staking account/,
    );

    const paid = paidCallEscrowArgs({
      receiver: ACCOUNT,
      recipientCommitment: COMMITMENT,
      recoveryCommitment: RECOVERY,
      relayerTip: 3n,
      nonce: NONCE,
    });
    expect(() => encodeRunWithUserOp(userOp(ACCOUNT), paid)).not.toThrow();
    expect(() => encodeStakeEscrowDeploy(paid)).toThrow(/runWithUserOp/);
  });

  it('builds finish args that anyone can run and registers them', () => {
    const finish = finishEscrowArgs({
      recipientCommitment: COMMITMENT,
      recoveryCommitment: RECOVERY,
      maxTip: 9n,
      nonce: NONCE,
    });
    expect(finish.route).toBe(StakeEscrowRoute.FINISH);
    expect(finish.relayerTip).toBe(9n);
    expect(decodeFunctionData({ abi: StakeEscrowFactoryAbi, data: encodeStakeEscrowDeploy(finish) }).functionName).toBe(
      'deployAndExecute',
    );
    expect(decodeFunctionData({ abi: StakeEscrowFactoryAbi, data: encodeRegisterFinish(finish) }).functionName).toBe(
      'registerFinish',
    );
    expect(() => encodeRunWithUserOp(userOp(ACCOUNT), finish)).toThrow(/only an unstake or paid-call/);
    expect(() => encodeStakeEscrowDeploy({ ...finish, minOut: 1n })).toThrow(/minOut/);
    expect(decodeFunctionData({ abi: StakeEscrowFactoryAbi, data: encodeConfirmLeg(ACCOUNT) }).args).toEqual([ACCOUNT]);
  });

  it('rejects args the escrow could not execute', () => {
    const base = stakeEscrowArgs({
      receiver: '0x1111111111111111111111111111111111111111',
      minShares: 0n,
      recoveryCommitment: RECOVERY,
      relayerTip: 0n,
      nonce: NONCE,
    });
    expect(() => encodeStakeEscrowDeploy({ ...base, receiver: `0x${'0'.repeat(40)}` })).toThrow(/receiver/);
    expect(() => encodeStakeEscrowDeploy({ ...base, recoveryCommitment: `0x${'0'.repeat(64)}` })).toThrow(
      /recoveryCommitment/,
    );
    expect(() => encodeStakeEscrowDeploy({ ...base, recipientCommitment: RECOVERY })).toThrow(/recipientCommitment/);
    expect(() => encodeStakeEscrowDeploy({ ...base, route: 7 as StakeEscrowRoute })).toThrow(/unknown/);
  });
});
