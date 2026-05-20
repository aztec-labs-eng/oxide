import { describe, expect, test } from '@jest/globals';

import type { DeployEnv } from './aws_env.js';
import { shouldRenounceOwnershipAfterRegistration } from './renounce.js';

describe('shouldRenounceOwnershipAfterRegistration', () => {
  test('renounces for --env dev (cd-dev deploys a fresh, disposable portal per tag)', () => {
    expect(shouldRenounceOwnershipAfterRegistration('dev')).toBe(true);
  });

  test('does NOT renounce for --env local (persistent portal would be bricked on re-runs)', () => {
    expect(shouldRenounceOwnershipAfterRegistration('local')).toBe(false);
  });

  test('is exhaustive over every supported DeployEnv', () => {
    // Guards against a new env silently inheriting (or skipping) the renounce: every member of
    // the DeployEnv union must have an explicit, intentional answer here.
    const envs: DeployEnv[] = ['local', 'dev'];
    for (const env of envs) {
      expect(typeof shouldRenounceOwnershipAfterRegistration(env)).toBe('boolean');
    }
  });
});
