import { describe, expect, test } from '@jest/globals';

import { versionStateKey } from './version_infra.js';

describe('version infra addressing', () => {
  test('one state key per (env, version) in the account state bucket', () => {
    expect(versionStateKey('staging', 'v8')).toBe('oxide-infra/staging/versions/v8/terraform.tfstate');
  });
});
