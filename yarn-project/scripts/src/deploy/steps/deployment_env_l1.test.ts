import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';

import { describe, expect, it } from '@jest/globals';

import { resolveRegistrationSchedule } from './deployment_env_l1.js';

const ARGV0 = ['node', 'deployment_env_l1.js'];

describe('resolveRegistrationSchedule', () => {
  it('takes the schedule from the profile on a deployment env that does not require it restated', () => {
    expect(resolveRegistrationSchedule(profileFor('dev'), ARGV0)).toEqual({
      registrationMin: 10_000_000_000_000_000_000n,
      registrationFee: 5_000_000_000_000_000_000n,
    });
  });

  // Real money, so the operator types the numbers and the profile checks the typing.
  it('refuses a prod deploy that does not restate the schedule', () => {
    expect(() => resolveRegistrationSchedule(profileFor('prod'), ARGV0)).toThrow(/requires --registration-min/);
    expect(() =>
      resolveRegistrationSchedule(profileFor('prod'), [...ARGV0, '--registration-min', '10000000000000000000']),
    ).toThrow(/requires --registration-fee/);
  });

  it('accepts a prod deploy that restates the schedule the profile carries', () => {
    expect(
      resolveRegistrationSchedule(profileFor('prod'), [
        ...ARGV0,
        '--registration-min',
        '10000000000000000000',
        '--registration-fee',
        '5000000000000000000',
      ]),
    ).toEqual({ registrationMin: 10_000_000_000_000_000_000n, registrationFee: 5_000_000_000_000_000_000n });
  });

  // A flag is confirmation, never an override: repricing belongs in the profile, where it is reviewed.
  it('refuses a flag that disagrees with the profile, on any deployment env', () => {
    expect(() =>
      resolveRegistrationSchedule(profileFor('dev'), [...ARGV0, '--registration-fee', '4000000000000000000']),
    ).toThrow(/disagrees with the 'dev' profile's 5000000000000000000/);
    expect(() =>
      resolveRegistrationSchedule(profileFor('prod'), [
        ...ARGV0,
        '--registration-min',
        '10000000000000000000',
        '--registration-fee',
        '1',
      ]),
    ).toThrow(/disagrees with the 'prod' profile/);
  });
});
