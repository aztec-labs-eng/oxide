import { expect, test } from '@jest/globals';

import { PLACEHOLDER } from './index.js';

test('placeholder export', () => {
  expect(PLACEHOLDER).toBe('resolver-lib');
});
