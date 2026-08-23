import { describe, expect, it } from '@jest/globals';

import { childArgs } from './child_command.js';

describe('childArgs', () => {
  it('does not forward --yes to a child that has no approval flag', () => {
    expect(childArgs('oxide secrets --env staging --tree protocol', 'none')).toEqual([
      'secrets',
      '--env',
      'staging',
      '--tree',
      'protocol',
    ]);
  });

  it('forwards --yes when the child explicitly accepts it', () => {
    expect(childArgs('oxide bootstrap --env staging --tree protocol', 'yes')).toEqual([
      'bootstrap',
      '--env',
      'staging',
      '--tree',
      'protocol',
      '--yes',
    ]);
  });
});
