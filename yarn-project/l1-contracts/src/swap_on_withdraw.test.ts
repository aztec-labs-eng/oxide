import { describe, expect, test } from '@jest/globals';
import { encodeEventTopics } from 'viem';

import { LegacySwapEscrowEventsAbi } from './swap_on_withdraw.js';

describe('LegacySwapEscrowEventsAbi', () => {
  // The topics the prod swap escrow factory 0x03b21bba8e75a1bd0354c5ecbec078cf59c85343 and its implementation emit.
  test.each([
    ['SwapEscrowExecuted', '0xe2a7af9cee4346563aea77a4704d23c228387fb042a1890f6f97b13062ad030a'],
    ['SwapEscrowRecovered', '0xf5850287af0ca862510157c5cab36241cee76b2b995cdcdc15349df1053ae9b8'],
  ] as const)('%s matches the deployed topic', (eventName, topic) => {
    expect(encodeEventTopics({ abi: LegacySwapEscrowEventsAbi, eventName })[0]).toBe(topic);
  });
});
