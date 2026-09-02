import { describe, expect, it } from '@jest/globals';

import type { DeploymentEntry, VersionRecord } from '../lib/deployment_env_manifest.js';
import { assertRepublishGitSha } from './update_deployment_env_manifest.js';

const LIVE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);

function entry(gitSha: string): DeploymentEntry {
  return { version: 'v1', gitSha, timestamp: '2026-09-02T00:00:00.000Z' } as DeploymentEntry;
}

const prior: VersionRecord = { current: entry(LIVE_SHA), history: [] };

describe('assertRepublishGitSha', () => {
  it('lets a first publish through', () => {
    expect(() => assertRepublishGitSha(undefined, entry(HEAD_SHA), false)).not.toThrow();
  });

  it('lets a republish under the live sha through', () => {
    expect(() => assertRepublishGitSha(prior, entry(LIVE_SHA), false)).not.toThrow();
  });

  it('refuses a republish that would move the gitSha without --git-sha, naming both shas and the wallet pin', () => {
    expect(() => assertRepublishGitSha(prior, entry(HEAD_SHA), false)).toThrow(
      new RegExp(`${LIVE_SHA}.*${HEAD_SHA}.*WEB_WALLET_OXIDE_EXPECTED_GIT_SHA.*--git-sha ${LIVE_SHA}`),
    );
  });

  it('lets an explicit --git-sha move it', () => {
    expect(() => assertRepublishGitSha(prior, entry(HEAD_SHA), true)).not.toThrow();
  });
});
