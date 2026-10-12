import { describe, expect, it } from '@jest/globals';
import { decodeFunctionData } from 'viem';

import {
  StakeEscrowFactoryAbi,
  StakeEscrowRoute,
  encodeStakeEscrowDeploy,
  predictStakeEscrowAddressLocally,
  stakeEscrowArgs,
  unstakeEscrowArgs,
} from './stake_escrow.js';

const RECOVERY = `0x${'0'.repeat(61)}abc` as const;
const NONCE = `0x${'0'.repeat(62)}42` as const;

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

  it('builds unstake args with a commitment and no receiver', () => {
    const args = unstakeEscrowArgs({
      recipientCommitment: `0x${'0'.repeat(63)}9`,
      minDai: 10n,
      recoveryCommitment: RECOVERY,
      relayerTip: 0n,
      nonce: NONCE,
    });
    expect(args.route).toBe(StakeEscrowRoute.UNSTAKE);
    expect(BigInt(args.receiver)).toBe(0n);
    expect(() => encodeStakeEscrowDeploy(args)).not.toThrow();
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
