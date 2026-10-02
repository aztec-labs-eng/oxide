import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, test } from '@jest/globals';

import { MAINNET_CHAIN_ID, MAINNET_DAI, MAINNET_DEPOSIT_TOKENS, depositTokensFor } from './deposit_tokens.js';

const SEPOLIA = 11_155_111n;
const TEST_TOKEN = EthAddress.fromString('0x1111111111111111111111111111111111111111');

describe('deposit tokens', () => {
  test('mainnet accepts the swap inputs, other chains only the portal underlying', () => {
    expect(depositTokensFor(MAINNET_CHAIN_ID, MAINNET_DAI)).toEqual(MAINNET_DEPOSIT_TOKENS);
    expect(depositTokensFor(SEPOLIA, TEST_TOKEN)).toEqual([TEST_TOKEN]);
  });
});
