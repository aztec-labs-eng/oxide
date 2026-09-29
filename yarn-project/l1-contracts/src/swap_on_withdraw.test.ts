import { describe, expect, test } from '@jest/globals';
import type { Address, Hex } from 'viem';

import { type SwapEscrowArgs, SwapRoute, decodeSwapEscrowDeploy, encodeSwapEscrowDeploy } from './swap_on_withdraw.js';

const ARGS: SwapEscrowArgs = {
  route: SwapRoute.ETH,
  recipient: '0x4444444444444444444444444444444444444444' as Address,
  recoveryCommitment: `0x${'77'.repeat(32)}` as Hex,
  relayerTip: 5n,
  nonce: `0x${'ab'.repeat(32)}` as Hex,
};

describe('decodeSwapEscrowDeploy', () => {
  test('round-trips the deploy-and-execute arguments', () => {
    expect(decodeSwapEscrowDeploy(encodeSwapEscrowDeploy(ARGS))).toEqual(ARGS);
  });

  test('returns undefined for other calldata', () => {
    expect(decodeSwapEscrowDeploy(`0xa9059cbb${'00'.repeat(64)}`)).toBeUndefined();
    expect(decodeSwapEscrowDeploy('0x')).toBeUndefined();
  });
});
