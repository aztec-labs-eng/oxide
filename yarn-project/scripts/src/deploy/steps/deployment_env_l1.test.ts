import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';

import { describe, expect, it } from '@jest/globals';

import { ZERO_ADDRESS } from '../../lib/deployment_env_manifest.js';
import { planPointerUpdates, resolveRegistrationSchedule } from './deployment_env_l1.js';

const ARGV0 = ['node', 'deployment_env_l1.js'];

describe('resolveRegistrationSchedule', () => {
  it('takes the schedule from the profile on a deployment env that does not require it restated', () => {
    expect(resolveRegistrationSchedule(profileFor('dev'), ARGV0)).toEqual({
      registrationMin: 9_500_000_000_000_000_000n,
      registrationFee: 5_000_000_000_000_000_000n,
    });
  });

  // Real money, so the operator types the numbers and the profile checks the typing.
  it('refuses a prod deploy that does not restate the schedule', () => {
    expect(() => resolveRegistrationSchedule(profileFor('prod'), ARGV0)).toThrow(/requires --registration-min/);
    expect(() =>
      resolveRegistrationSchedule(profileFor('prod'), [...ARGV0, '--registration-min', '9500000000000000000']),
    ).toThrow(/requires --registration-fee/);
  });

  it('accepts a prod deploy that restates the schedule the profile carries', () => {
    expect(
      resolveRegistrationSchedule(profileFor('prod'), [
        ...ARGV0,
        '--registration-min',
        '9500000000000000000',
        '--registration-fee',
        '5000000000000000000',
      ]),
    ).toEqual({ registrationMin: 9_500_000_000_000_000_000n, registrationFee: 5_000_000_000_000_000_000n });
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
        '9500000000000000000',
        '--registration-fee',
        '1',
      ]),
    ).toThrow(/disagrees with the 'prod' profile/);
  });
});

const RESOLVER = '0x1111111111111111111111111111111111111111' as const;
const METADATA = '0x2222222222222222222222222222222222222222' as const;
const CONTROLLER = '0x3333333333333333333333333333333333333333' as const;
const UNSET = { resolver: ZERO_ADDRESS, accountMetadataRegistry: ZERO_ADDRESS, registrationController: ZERO_ADDRESS };
const LIVE = { resolver: RESOLVER, accountMetadataRegistry: METADATA, registrationController: CONTROLLER };

describe('planPointerUpdates', () => {
  const FRESH = {};
  const RETIRED = { retireController: CONTROLLER };

  it('sets every pointer on a registry this run deploys', () => {
    expect(planPointerUpdates(false, UNSET, FRESH)).toEqual({
      updateResolver: true,
      updateAccountMetadataRegistry: true,
      updateRegistrationController: true,
      registrationControllerWas: ZERO_ADDRESS,
    });
  });

  // A registry this run deploys carries nothing, so the decision does not depend on what the operator states.
  it('sets every pointer on a registry this run deploys even where a previous generation exists', () => {
    expect(planPointerUpdates(false, LIVE, FRESH).updateResolver).toBe(true);
  });

  it('sets every pointer on a preserved registry that carries none, which is a fresh deployment env', () => {
    expect(planPointerUpdates(true, UNSET, FRESH)).toEqual({
      updateResolver: true,
      updateAccountMetadataRegistry: true,
      updateRegistrationController: true,
      registrationControllerWas: ZERO_ADDRESS,
    });
  });

  // The contracts deployed against a preserved registry read this pointer on every sweep and this generation's module
  // does not answer that call, so a move strands every SIPA that holds funds. No decision unlocks it.
  it('never moves the resolver pointer of a preserved registry that already carries one', () => {
    expect(planPointerUpdates(true, LIVE, RETIRED, METADATA).updateResolver).toBe(false);
  });

  // The preserved set keeps the registry the pointer already names, so there is nothing to re-point.
  it('leaves the metadata pointer of a preserved registry alone', () => {
    expect(planPointerUpdates(true, LIVE, RETIRED, METADATA).updateAccountMetadataRegistry).toBe(false);
  });

  // The preserved address comes from recorded state and the pointer comes from the chain, so they can disagree.
  it('refuses a preserved metadata registry the NameRegistry does not name', () => {
    expect(() => planPointerUpdates(true, LIVE, RETIRED, RESOLVER)).toThrow(/recorded state and the chain disagree/);
  });

  it('refuses to move the registration controller of a preserved registry without the retirement decision', () => {
    expect(() => planPointerUpdates(true, { ...UNSET, registrationController: CONTROLLER }, FRESH)).toThrow(
      /--retire-legacy-registrations/,
    );
  });

  // The setter cannot compare and set, so naming the controller is what makes a retry against a moved pointer
  // refuse rather than retire a generation the operator never saw.
  it('refuses a retirement decision that names a different controller', () => {
    expect(() => planPointerUpdates(true, LIVE, { retireController: RESOLVER }, METADATA)).toThrow(
      /--retire-legacy-registrations/,
    );
  });

  it('moves the registration controller once the operator decides to retire the previous generation', () => {
    expect(planPointerUpdates(true, LIVE, RETIRED, METADATA)).toEqual({
      updateResolver: false,
      updateAccountMetadataRegistry: false,
      updateRegistrationController: true,
      registrationControllerWas: CONTROLLER,
    });
  });

  // The controller value the decision read is carried out, so the write can refuse state that moved under it.
  it('reports the controller the decision was made against', () => {
    expect(planPointerUpdates(true, LIVE, RETIRED, METADATA).registrationControllerWas).toBe(CONTROLLER);
  });
});

describe('preserving registration settlement', () => {
  const current = {
    resolver: '0xresolver',
    accountMetadataRegistry: '0xmetadata',
    registrationController: '0xcontroller',
  };
  it('allows explicit preservation without moving the metadata and resolver pointers', () => {
    expect(
      planPointerUpdates(
        true,
        current,
        { preserveController: current.registrationController },
        current.accountMetadataRegistry,
      ),
    ).toEqual({
      registrationControllerWas: current.registrationController,
      updateResolver: false,
      updateAccountMetadataRegistry: false,
      updateRegistrationController: true,
    });
  });
  it('rejects a changed active controller', () => {
    expect(() =>
      planPointerUpdates(true, current, { preserveController: '0xother' }, current.accountMetadataRegistry),
    ).toThrow('must match');
  });
  it('rejects conflicting retirement and preservation', () => {
    expect(() =>
      planPointerUpdates(
        true,
        current,
        { preserveController: current.registrationController, retireController: current.registrationController },
        current.accountMetadataRegistry,
      ),
    ).toThrow('Choose preserve or retire');
  });
});
