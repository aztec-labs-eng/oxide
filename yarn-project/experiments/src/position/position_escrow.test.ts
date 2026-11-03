import { describe, expect, it } from '@jest/globals';
import { type Hex, decodeFunctionData, encodeAbiParameters } from 'viem';

import {
  PositionConversion,
  PositionDirection,
  type PositionEscrowArgs,
  PositionEscrowFactoryAbi,
  encodePositionEscrowArgs,
  encodePositionEscrowDeploy,
  parsePositionConversion,
  positionEscrowFundingAsset,
} from './position_escrow.js';

const args: PositionEscrowArgs = {
  direction: PositionDirection.Out,
  recipientCommitment: `0x${'ab'.repeat(32)}` as Hex,
  recoveryCommitment: `0x00${'cd'.repeat(31)}` as Hex,
  relayerTip: 123n,
  nonce: `0x${'ef'.repeat(32)}` as Hex,
};

describe('position escrow args', () => {
  it('encode as the factory ABI encodes its Args struct', () => {
    const predict = PositionEscrowFactoryAbi.find(
      item => item.type === 'function' && item.name === 'predictEscrowAddress',
    );
    if (!predict || predict.type !== 'function') {
      throw new Error('PositionEscrowFactory has no predictEscrowAddress');
    }
    expect(encodePositionEscrowArgs(args)).toBe(encodeAbiParameters(predict.inputs, [args]));
  });

  it('deploy and run the escrow they commit to', () => {
    const call = decodeFunctionData({ abi: PositionEscrowFactoryAbi, data: encodePositionEscrowDeploy(args) });
    expect(call.functionName).toBe('deployAndExecute');
    expect(call.args).toEqual([args]);
  });

  it('refuse an unknown direction', () => {
    expect(() => encodePositionEscrowArgs({ ...args, direction: 2 as PositionDirection })).toThrow(
      /unknown position direction/,
    );
  });
});

describe('position conversions and funding', () => {
  it('parse the conversion variable of a feature', () => {
    expect(parsePositionConversion('None')).toBe(PositionConversion.None);
    expect(parsePositionConversion('DaiUsds')).toBe(PositionConversion.DaiUsds);
    expect(parsePositionConversion('Psm')).toBe(PositionConversion.Psm);
    expect(parsePositionConversion('UniswapV3')).toBe(PositionConversion.UniswapV3);
    expect(() => parsePositionConversion('daiUsds')).toThrow(/unknown position conversion/);
    expect(() => parsePositionConversion(1)).toThrow(/unknown position conversion/);
  });

  it("fund a move in with Main's asset and a move out with vault shares", () => {
    const assets = { mainAsset: 'dai', vault: 'shares' };
    expect(positionEscrowFundingAsset(PositionDirection.In, assets)).toBe('dai');
    expect(positionEscrowFundingAsset(PositionDirection.Out, assets)).toBe('shares');
  });
});
