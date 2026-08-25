import { describe, expect, it } from '@jest/globals';

import { assertEnvironmentDestroyAllowed } from './environment_destroy.js';

describe('environment destroy policy', () => {
  it('follows each environment automation policy', () => {
    for (const env of ['dev', 'staging'] as const) {
      expect(() => assertEnvironmentDestroyAllowed(env)).not.toThrow();
    }
    expect(() => assertEnvironmentDestroyAllowed('prod')).toThrow(
      "oxide env destroy is unsupported for non-ephemeral environment 'prod'. No resources were changed.",
    );
  });
});
