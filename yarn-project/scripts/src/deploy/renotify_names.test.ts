import type { FpcBeneficiaryBurn } from '@oxide/deploy-lib/state.js';

import { describe, expect, it } from '@jest/globals';
import type { PublicClient } from 'viem';

import {
  type NameClaim,
  type NameNotification,
  assertOwnersOfFactory,
  factoryOfTargetFpc,
  planRenotify,
} from './renotify_names.js';

const ALICE = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BOB = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const N1 = `0x${'11'.repeat(32)}`;
const N2 = `0x${'22'.repeat(32)}`;
const N3 = `0x${'33'.repeat(32)}`;
const OLD_FPC = `0x${'01'.repeat(32)}`;
const NEW_FPC = `0x${'02'.repeat(32)}`;
const TARGET = { l2Recipient: NEW_FPC, rollupVersion: 5n };

const alice: NameClaim = { owner: ALICE, nameHash: N1 };
const bob: NameClaim = { owner: BOB, nameHash: N3 };

function notified(claim: NameClaim, over: Partial<NameNotification> = {}): NameNotification {
  return { user: claim.owner, nameHash: claim.nameHash, l2Recipient: NEW_FPC, rollupVersion: 5n, ...over };
}

describe('planRenotify', () => {
  it('sends to every claimed owner when nothing was notified to the target', () => {
    expect(planRenotify([alice, bob], [], TARGET)).toEqual([alice, bob]);
  });

  it('sends once per owner when the registry logged the same claim twice', () => {
    expect(planRenotify([alice, alice, bob], [], TARGET)).toEqual([alice, bob]);
  });

  it('sends the latest name of an owner who changed names', () => {
    const renamed = { owner: ALICE, nameHash: N2 };
    expect(planRenotify([alice, renamed], [], TARGET)).toEqual([renamed]);
  });

  it('skips a claim already notified to the target recipient and rollup version', () => {
    expect(planRenotify([alice, bob], [notified(alice)], TARGET)).toEqual([bob]);
  });

  it('still sends after a rename when only the previous name was notified', () => {
    const renamed = { owner: ALICE, nameHash: N2 };
    expect(planRenotify([alice, renamed], [notified(alice)], TARGET)).toEqual([renamed]);
  });

  it('does not count a notification to the previous recipient', () => {
    expect(planRenotify([alice], [notified(alice, { l2Recipient: OLD_FPC })], TARGET)).toEqual([alice]);
  });

  it('does not count a notification to another rollup version', () => {
    expect(planRenotify([alice], [notified(alice, { rollupVersion: 4n })], TARGET)).toEqual([alice]);
  });

  it('matches owners, name hashes and recipients case-insensitively', () => {
    const shout = (s: string) => s.toUpperCase().replace('0X', '0x');
    const claim = { owner: shout(ALICE), nameHash: shout(N1) };
    expect(planRenotify([claim], [notified(alice, { l2Recipient: shout(NEW_FPC) })], TARGET)).toEqual([]);
  });

  it('returns nothing when the registry holds no names', () => {
    expect(planRenotify([], [notified(alice)], TARGET)).toEqual([]);
  });
});

const FACTORY = '0x1111111111111111111111111111111111111111';
const OTHER_FACTORY = '0x2222222222222222222222222222222222222222';
const burn = (over: Partial<FpcBeneficiaryBurn> = {}): FpcBeneficiaryBurn => ({
  portal: '0x3333333333333333333333333333333333333333',
  beneficiary: NEW_FPC,
  fpcFunder: '0x5555555555555555555555555555555555555555',
  version: 'v9',
  accountFactory: FACTORY,
  ...over,
});

describe('factoryOfTargetFpc', () => {
  it('takes the factory the recorded burns of the target agree on', () => {
    expect(factoryOfTargetFpc([burn({ beneficiary: OLD_FPC, accountFactory: OTHER_FACTORY }), burn()], NEW_FPC)).toBe(
      FACTORY,
    );
  });

  it('refuses a target with no recorded burn', () => {
    expect(() => factoryOfTargetFpc([burn({ beneficiary: OLD_FPC })], NEW_FPC)).toThrow(/no recorded FPC burn/);
  });

  // A burn taken before the field existed says nothing about the factory, and the current factory is not evidence
  // of the factory of that day.
  it('refuses a burn that carries no factory', () => {
    expect(() => factoryOfTargetFpc([burn({ accountFactory: undefined })], NEW_FPC)).toThrow(/carry no accountFactory/);
  });

  it('refuses burns of one target that name different factories', () => {
    expect(() => factoryOfTargetFpc([burn(), burn({ accountFactory: OTHER_FACTORY })], NEW_FPC)).toThrow(
      /conflicting evidence/,
    );
  });
});

describe('assertOwnersOfFactory', () => {
  const BOOTSTRAP = '0x4444444444444444444444444444444444444444';
  /** A factory that derives `derives` and nothing else. Every account answers the same bootstrap key. */
  const chain = (derives: Record<string, string>) =>
    ({
      readContract: ({ functionName, args }: { functionName: string; args?: unknown[] }) =>
        Promise.resolve(functionName === 'bootstrapOwner' ? BOOTSTRAP : (derives[String(args?.[0])] ?? OTHER_FACTORY)),
    }) as unknown as PublicClient;

  it('passes when the factory derives every account', async () => {
    await expect(assertOwnersOfFactory(chain({ [BOOTSTRAP]: ALICE }), FACTORY, [ALICE])).resolves.toBeUndefined();
  });

  // The whole pass stops before it sends anything, because the evidence does not cover every account.
  it('refuses the pass when the factory derives none of the accounts', async () => {
    await expect(assertOwnersOfFactory(chain({ [BOOTSTRAP]: BOB }), FACTORY, [ALICE, BOB])).rejects.toThrow(
      /1 of 2 accounts that hold a name were not deployed by the account factory/,
    );
  });
});
