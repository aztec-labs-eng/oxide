import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';

import { MAINNET_DAI, MAINNET_USDC, MAINNET_USDT } from '@oxide/l1-contracts';
import { addressKey } from '@oxide/watcher-lib/address-key';

import { describe, expect, it } from '@jest/globals';

import { PayoutTokenRegistry } from './payout_token_registry.js';

const TESTNET = 11155111n;

/** Records each token that it is asked about, and supports each token not in `refused`. */
function fakePricer(checked: EthAddress[] = [], refused: EthAddress[] = []) {
  return {
    supports: (token: EthAddress) => {
      checked.push(token);
      return Promise.resolve(!refused.some(other => other.equals(token)));
    },
  };
}

/** A logger that records the info and warn messages. */
function recordingLog() {
  const info: string[] = [];
  const warn: string[] = [];
  const log = { info: (m: string) => info.push(m), warn: (m: string) => warn.push(m) } as unknown as Logger;
  return { info, warn, log };
}

/** A logger whose messages no test reads. */
const quiet = recordingLog().log;

/** The accepted tokens as `list()` reports them. */
const keys = (...tokens: EthAddress[]) => tokens.map(token => addressKey(token));
/** Tokens as sorted keys, because the order of the watched tokens is not part of the rule. */
const asSet = (tokens: EthAddress[]) => tokens.map(token => addressKey(token)).sort();

describe('PayoutTokenRegistry', () => {
  const dai = EthAddress.random();
  const sUsds = EthAddress.random();

  /**
   * A default registry with each of `tokens` registered as a deployment, as `runRelayer` does at startup: the first one
   * is the pinned deployment.
   */
  async function registered(chainId: bigint, tokens: EthAddress[], pricer = fakePricer(), log = quiet) {
    const registry = await PayoutTokenRegistry.create(pricer, undefined, { chainId, log });
    for (const [index, token] of tokens.entries()) {
      await registry.addDeployment({ label: `v${index + 1}`, token, pinned: index === 0 });
    }
    return registry;
  }

  it('starts empty and accepts the token of every registered deployment, so the sUSDS worker accepts DAI', async () => {
    const empty = await PayoutTokenRegistry.create(fakePricer(), undefined, { chainId: TESTNET, log: quiet });
    expect(empty.list()).toEqual([]);
    const registry = await registered(TESTNET, [sUsds, dai]);
    expect(registry.list()).toEqual(keys(sUsds, dai));
    expect(registry.accepts(dai)).toBe(true);
    expect(registry.accepts(EthAddress.random())).toBe(false);
  });

  it('accepts DAI on mainnet, where deposit sweeps pay out in DAI', async () => {
    const registry = await registered(1n, [sUsds]);
    expect(registry.list()).toEqual(keys(sUsds, MAINNET_DAI));
  });

  it('widens the tokens for a worker that already holds the registry, and logs the change', async () => {
    const { info, log } = recordingLog();
    const registry = await registered(TESTNET, [dai], fakePricer(), log);
    // A worker started before the addition holds the same registry as its filter.
    const filter = registry;
    expect(filter.accepts(sUsds)).toBe(false);

    await registry.addDeployment({ label: 'v2', token: sUsds, pinned: false });
    expect(filter.accepts(sUsds)).toBe(true);
    expect(info).toEqual([
      `accepting ${dai.toString()} as a payout token for every worker, from deployment v1`,
      `accepting ${sUsds.toString()} as a payout token for every worker, from deployment v2`,
    ]);
  });

  it('asks the pricer about a token only when it is new', async () => {
    const checked: EthAddress[] = [];
    const registry = await registered(TESTNET, [dai, sUsds], fakePricer(checked));
    expect(checked).toEqual([dai, sUsds]);
    checked.length = 0;
    await registry.addDeployment({ label: 'v3', token: dai, pinned: false });
    expect(checked).toEqual([]);
  });

  it('skips a token that the pricer refuses, from a deployment that is not pinned, and warns once', async () => {
    const odd = EthAddress.random();
    const { warn, log } = recordingLog();
    const registry = await registered(TESTNET, [dai], fakePricer([], [odd]), log);
    await registry.addDeployment({ label: 'v3', token: odd, pinned: false });
    await registry.addDeployment({ label: 'v3', token: odd, pinned: false });
    expect(registry.list()).toEqual(keys(dai));
    expect(warn).toEqual([`skipping ${odd.toString()} as a payout token from deployment v3: it has no price source`]);
  });

  it('fails the pinned deployment with a token that the pricer refuses and adds nothing', async () => {
    const odd = EthAddress.random();
    const registry = await PayoutTokenRegistry.create(fakePricer([], [odd]), undefined, {
      chainId: TESTNET,
      log: quiet,
    });
    await expect(registry.addDeployment({ label: 'v1', token: odd, pinned: true })).rejects.toThrow(
      `deployment v1: token ${odd.toString()} has no price source`,
    );
    expect(registry.list()).toEqual([]);
  });

  it('names the deployment when the pricer fails', async () => {
    const pricer = { supports: () => Promise.reject(new Error('not a token')) };
    const registry = await PayoutTokenRegistry.create(pricer, undefined, { chainId: TESTNET, log: quiet });
    await expect(registry.addDeployment({ label: 'v2', token: sUsds, pinned: false })).rejects.toThrow(
      'deployment v2: not a token',
    );
  });

  it('keeps a configured list fixed, after it asks the pricer about each token', async () => {
    const checked: EthAddress[] = [];
    const registry = await PayoutTokenRegistry.create(fakePricer(checked), [dai, sUsds], { chainId: 1n, log: quiet });
    expect(checked).toEqual([dai, sUsds]);
    await registry.addDeployment({ label: 'v4', token: EthAddress.random(), pinned: false });
    expect(registry.list()).toEqual(keys(dai, sUsds));
  });

  it('fails startup when the configured list is empty', async () => {
    await expect(PayoutTokenRegistry.create(fakePricer(), [], { chainId: TESTNET, log: quiet })).rejects.toThrow(
      'the configured payout tokens must contain at least one token',
    );
  });

  it('fails startup when the pricer refuses one configured token', async () => {
    await expect(
      PayoutTokenRegistry.create(fakePricer([], [sUsds]), [dai, sUsds], { chainId: TESTNET, log: quiet }),
    ).rejects.toThrow(`token ${sUsds.toString()} has no price source`);
  });

  describe('watched tokens', () => {
    it('on mainnet, a relayer that serves only sUSDS also watches DAI, USDC and USDT, because it accepts DAI', async () => {
      const registry = await registered(1n, [sUsds]);
      expect(asSet(registry.watchedTokens())).toEqual(asSet([MAINNET_DAI, MAINNET_USDC, MAINNET_USDT, sUsds]));
    });

    it('a configured list sets the watched tokens, and a later deployment does not change them', async () => {
      const registry = await PayoutTokenRegistry.create(fakePricer(), [sUsds], { chainId: 1n, log: quiet });
      expect(registry.watchedTokens()).toEqual([sUsds]);
      await registry.addDeployment({ label: 'v2', token: MAINNET_DAI, pinned: false });
      expect(registry.watchedTokens()).toEqual([sUsds]);
    });

    it('a worker that reads the watched tokens sees a token that a later deployment adds', async () => {
      const registry = await registered(TESTNET, [dai]);
      // A worker started before the addition reads the watched tokens through this getter.
      const watched = () => registry.watchedTokens();
      expect(watched()).toEqual([dai]);

      await registry.addDeployment({ label: 'v2', token: sUsds, pinned: false });
      expect(watched()).toEqual([dai, sUsds]);
    });
  });
});
