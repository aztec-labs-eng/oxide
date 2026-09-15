import { describe, expect, it } from '@jest/globals';

import { type NameClaim, type NameNotification, planRenotify } from './renotify_names.js';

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
