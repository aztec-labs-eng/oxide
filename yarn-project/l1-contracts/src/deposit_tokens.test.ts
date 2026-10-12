import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { describe, expect, test } from '@jest/globals';

import {
  MAINNET_CHAIN_ID,
  MAINNET_DAI,
  MAINNET_DEPOSIT_TOKENS,
  MAINNET_USDC,
  MAINNET_USDT,
  depositPayoutTokenFor,
  depositTokensFor,
} from './deposit_tokens.js';
import { SipaIntent } from './sipa_factory.js';

const SEPOLIA = 11_155_111n;
const TEST_TOKEN = EthAddress.fromString('0x1111111111111111111111111111111111111111');

describe('deposit tokens', () => {
  test('mainnet accepts the swap inputs, other chains only the portal underlying', () => {
    expect(depositTokensFor(MAINNET_CHAIN_ID, MAINNET_DAI)).toEqual(MAINNET_DEPOSIT_TOKENS);
    expect(depositTokensFor(SEPOLIA, TEST_TOKEN)).toEqual([TEST_TOKEN]);
  });

  test('a mainnet registration of USDC or USDT pays out in DAI', () => {
    expect(depositPayoutTokenFor(MAINNET_CHAIN_ID, MAINNET_USDC, SipaIntent.Registration).equals(MAINNET_DAI)).toBe(
      true,
    );
    expect(depositPayoutTokenFor(MAINNET_CHAIN_ID, MAINNET_USDT, SipaIntent.Registration).equals(MAINNET_DAI)).toBe(
      true,
    );
  });

  test('every other sweep pays out in the sent token', () => {
    expect(depositPayoutTokenFor(MAINNET_CHAIN_ID, MAINNET_DAI, SipaIntent.Registration).equals(MAINNET_DAI)).toBe(
      true,
    );
    for (const intent of [SipaIntent.Deposit, SipaIntent.UpdateMetadata]) {
      expect(depositPayoutTokenFor(MAINNET_CHAIN_ID, MAINNET_USDC, intent).equals(MAINNET_USDC)).toBe(true);
      expect(depositPayoutTokenFor(MAINNET_CHAIN_ID, MAINNET_USDT, intent).equals(MAINNET_USDT)).toBe(true);
    }
    expect(depositPayoutTokenFor(SEPOLIA, TEST_TOKEN, SipaIntent.Registration).equals(TEST_TOKEN)).toBe(true);
  });
});
