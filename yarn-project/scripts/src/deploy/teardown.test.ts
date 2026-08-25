import { describe, expect, it } from '@jest/globals';

import { assertVersionMayBeTornDown } from './teardown.js';

describe('version teardown safety', () => {
  it('allows a version that the resolver is not following', () => {
    expect(() => assertVersionMayBeTornDown({}, 'v4', false)).not.toThrow();
    expect(() => assertVersionMayBeTornDown({ liveVersion: 'v5' }, 'v4', false)).not.toThrow();
  });

  it('refuses the active version before changing anything', () => {
    expect(() => assertVersionMayBeTornDown({ liveVersion: 'v4' }, 'v4', false)).toThrow(
      /active or pending cutover state.*Cut over/,
    );
  });

  it('refuses exact deployment and pending-cutover references even if live-version is stale', () => {
    const publishedDeploymentId = 'dev-oxide-v4-20260825t040735068z';
    expect(() =>
      assertVersionMayBeTornDown({ liveDeploymentId: publishedDeploymentId, publishedDeploymentId }, 'v4', false),
    ).toThrow(/active or pending cutover state/);
    expect(() =>
      assertVersionMayBeTornDown(
        { pendingCutover: { version: 'v4', deploymentId: publishedDeploymentId } },
        'v4',
        false,
      ),
    ).toThrow(/active or pending cutover state/);
  });

  it('allows env destroy to retire the active last version through its quiesce path', () => {
    expect(() => assertVersionMayBeTornDown({ liveVersion: 'v4' }, 'v4', true)).not.toThrow();
    expect(() =>
      assertVersionMayBeTornDown({ pendingCutover: { version: 'v4', deploymentId: 'deployment-4' } }, 'v4', true),
    ).not.toThrow();
  });
});
