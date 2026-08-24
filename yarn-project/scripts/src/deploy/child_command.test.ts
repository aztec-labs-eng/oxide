import { describe, expect, it } from '@jest/globals';

import { childArgs } from './child_command.js';

describe('childArgs', () => {
  it('does not forward --yes to a child that has no approval flag', () => {
    expect(childArgs('oxide protocol secrets --env staging', 'none')).toEqual([
      'protocol',
      'secrets',
      '--env',
      'staging',
    ]);
  });

  it('forwards --yes when the child explicitly accepts it', () => {
    expect(childArgs('oxide protocol bootstrap --env staging', 'yes')).toEqual([
      'protocol',
      'bootstrap',
      '--env',
      'staging',
      '--yes',
    ]);
  });
});
