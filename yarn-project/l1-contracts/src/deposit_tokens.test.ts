import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { describe, expect, test } from '@jest/globals';

import {
  MAINNET_CBBTC,
  MAINNET_CHAIN_ID,
  MAINNET_DAI,
  MAINNET_USDC,
  MAINNET_USDT,
  MAINNET_WBTC,
  MAINNET_WETH,
  NATIVE_ETH,
  depositPayoutPerSentFor,
  depositPayoutTokenFor,
  depositTokenBalanceRead,
  depositTokensFor,
  sweepTokensFor,
} from './deposit_tokens.js';
import { MULTICALL3_ADDRESS } from './sipa_sweep_operation.js';

const SEPOLIA = 11_155_111n;
const TEST_TOKEN = EthAddress.fromString('0x1111111111111111111111111111111111111111');
const OTHER_TOKEN = EthAddress.fromString('0x2222222222222222222222222222222222222222');
/** A mainnet token that no SIPA swaps, as sUSDS. */
const UNSWAPPED_TOKEN = EthAddress.fromString('0x3333333333333333333333333333333333333333');

/** The tokens as a sorted list of lowercase addresses, because the order of the watched tokens is not part of the rule. */
const asSet = (tokens: EthAddress[]) => tokens.map(token => token.toString().toLowerCase()).sort();

describe('deposit tokens', () => {
  test('mainnet accepts the tokens that pay out in DAI or the portal underlying, other chains only the underlying', () => {
    expect(depositTokensFor(MAINNET_CHAIN_ID, MAINNET_DAI)).toEqual([MAINNET_DAI, MAINNET_USDC, MAINNET_USDT]);
    expect(depositTokensFor(MAINNET_CHAIN_ID, MAINNET_WBTC)).toEqual([
      MAINNET_WBTC,
      MAINNET_DAI,
      MAINNET_USDC,
      MAINNET_USDT,
      MAINNET_CBBTC,
    ]);
    expect(depositTokensFor(MAINNET_CHAIN_ID, MAINNET_WETH)).toEqual([
      MAINNET_WETH,
      MAINNET_DAI,
      MAINNET_USDC,
      MAINNET_USDT,
      NATIVE_ETH,
    ]);
    expect(depositTokensFor(SEPOLIA, TEST_TOKEN)).toEqual([TEST_TOKEN]);
  });

  test('a mainnet sweep of USDC or USDT pays out in DAI', () => {
    expect(depositPayoutTokenFor(MAINNET_CHAIN_ID, MAINNET_USDC).equals(MAINNET_DAI)).toBe(true);
    expect(depositPayoutTokenFor(MAINNET_CHAIN_ID, MAINNET_USDT).equals(MAINNET_DAI)).toBe(true);
  });

  test('a mainnet sweep of cbBTC pays out in WBTC, and a sweep of ETH in WETH', () => {
    expect(depositPayoutTokenFor(MAINNET_CHAIN_ID, MAINNET_CBBTC).equals(MAINNET_WBTC)).toBe(true);
    expect(depositPayoutTokenFor(MAINNET_CHAIN_ID, NATIVE_ETH).equals(MAINNET_WETH)).toBe(true);
  });

  test('a payout unit is a sent unit scaled to the payout decimals', () => {
    expect(depositPayoutPerSentFor(MAINNET_CHAIN_ID, MAINNET_USDC)).toBe(10n ** 12n);
    expect(depositPayoutPerSentFor(MAINNET_CHAIN_ID, MAINNET_CBBTC)).toBe(1n);
    expect(depositPayoutPerSentFor(MAINNET_CHAIN_ID, MAINNET_DAI)).toBe(1n);
    expect(depositPayoutPerSentFor(SEPOLIA, MAINNET_USDC)).toBe(1n);
  });

  test('every other sweep pays out in the sent token', () => {
    expect(depositPayoutTokenFor(MAINNET_CHAIN_ID, MAINNET_DAI).equals(MAINNET_DAI)).toBe(true);
    expect(depositPayoutTokenFor(SEPOLIA, TEST_TOKEN).equals(TEST_TOKEN)).toBe(true);
  });
});

describe('sweepTokensFor', () => {
  test('on mainnet, a relayer that accepts DAI watches DAI, USDC and USDT, and each other accepted token', () => {
    expect(asSet(sweepTokensFor(MAINNET_CHAIN_ID, [MAINNET_DAI, UNSWAPPED_TOKEN]))).toEqual(
      asSet([MAINNET_DAI, MAINNET_USDC, MAINNET_USDT, UNSWAPPED_TOKEN]),
    );
  });

  test('on mainnet, a relayer that does not accept DAI watches no USDC, because a USDC sweep pays in DAI', () => {
    expect(sweepTokensFor(MAINNET_CHAIN_ID, [MAINNET_USDC, UNSWAPPED_TOKEN])).toEqual([UNSWAPPED_TOKEN]);
  });

  test('on mainnet, a relayer that accepts WBTC watches cbBTC, and one that does not accept WBTC does not', () => {
    expect(asSet(sweepTokensFor(MAINNET_CHAIN_ID, [MAINNET_WBTC]))).toEqual(asSet([MAINNET_WBTC, MAINNET_CBBTC]));
    expect(sweepTokensFor(MAINNET_CHAIN_ID, [MAINNET_CBBTC])).toEqual([]);
  });

  test('on mainnet, a relayer that accepts WETH watches ETH, and one that does not accept WETH does not', () => {
    expect(asSet(sweepTokensFor(MAINNET_CHAIN_ID, [MAINNET_WETH]))).toEqual(asSet([MAINNET_WETH, NATIVE_ETH]));
    expect(sweepTokensFor(MAINNET_CHAIN_ID, [MAINNET_DAI])).not.toContainEqual(NATIVE_ETH);
  });

  test('on other chains, a relayer watches each accepted token', () => {
    expect(sweepTokensFor(SEPOLIA, [TEST_TOKEN, OTHER_TOKEN])).toEqual([TEST_TOKEN, OTHER_TOKEN]);
  });
});

describe('depositTokenBalanceRead', () => {
  const holder = EthAddress.fromString('0x4444444444444444444444444444444444444444');

  test('reads an ERC20 balance from the token', () => {
    expect(depositTokenBalanceRead(TEST_TOKEN, holder)).toMatchObject({
      address: TEST_TOKEN.toString(),
      functionName: 'balanceOf',
      args: [holder.toString()],
    });
  });

  test('reads an ETH balance from Multicall3', () => {
    expect(depositTokenBalanceRead(NATIVE_ETH, holder)).toMatchObject({
      address: MULTICALL3_ADDRESS,
      functionName: 'getEthBalance',
      args: [holder.toString()],
    });
  });
});
