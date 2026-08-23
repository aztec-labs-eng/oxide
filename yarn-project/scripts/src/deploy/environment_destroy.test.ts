import { describe, expect, it } from '@jest/globals';

import { assertEnvironmentDestroyAllowed } from './environment_destroy.js';

describe('environment destroy policy', () => {
  it('allows only the ephemeral dev environment', () => {
    expect(() => assertEnvironmentDestroyAllowed('dev')).not.toThrow();
    for (const env of ['staging', 'prod'] as const) {
      expect(() => assertEnvironmentDestroyAllowed(env)).toThrow(
        `oxide env destroy is unsupported for non-ephemeral environment '${env}'. No resources were changed.`,
      );
    }
  });
});
