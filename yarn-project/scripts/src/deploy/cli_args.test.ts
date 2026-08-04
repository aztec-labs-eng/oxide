import { profileFor } from '@oxide/deploy-lib/env_profile.js';

import { describe, expect, it } from '@jest/globals';

import {
  STEPS,
  parseDeployArgs,
  parseImportArgs,
  parseSeedArgs,
  parseTeardownArgs,
  requireVersionLabel,
  selectSteps,
  stepsFor,
} from './cli_args.js';

describe('requireVersionLabel', () => {
  it('accepts DNS/tag-safe labels', () => {
    expect(requireVersionLabel('v4')).toBe('v4');
    expect(requireVersionLabel('vtest')).toBe('vtest');
    expect(requireVersionLabel('v4-rc1')).toBe('v4-rc1');
  });
  it('rejects malformed labels', () => {
    expect(() => requireVersionLabel('4v')).toThrow(/invalid version/);
    expect(() => requireVersionLabel('V4')).toThrow(/invalid version/);
    expect(() => requireVersionLabel('v_4')).toThrow(/invalid version/);
    expect(() => requireVersionLabel('')).toThrow(/invalid version/);
  });
});

describe('parseDeployArgs', () => {
  it('parses a bare deploy with version', () => {
    expect(parseDeployArgs(['--version', 'v4'])).toEqual({
      version: 'v4',
      from: undefined,
      to: undefined,
      only: undefined,
      plan: false,
      force: false,
      yes: false,
    });
  });

  it('parses --from / --plan / --force / --yes', () => {
    expect(parseDeployArgs(['--version', 'v4', '--from', '03-enclave-fleet', '--force', '--yes'])).toMatchObject({
      from: '03-enclave-fleet',
      force: true,
      yes: true,
    });
  });

  it('parses --to', () => {
    expect(parseDeployArgs(['--version', 'v4', '--to', '05-registry'])).toMatchObject({ to: '05-registry' });
  });

  it('parses --from with --to', () => {
    expect(parseDeployArgs(['--version', 'v4', '--from', '03-enclave-fleet', '--to', '05-registry'])).toMatchObject({
      from: '03-enclave-fleet',
      to: '05-registry',
    });
  });

  it('requires --version', () => {
    expect(() => parseDeployArgs([])).toThrow(/--version is required/);
  });

  it('rejects --only with --from / --to', () => {
    expect(() => parseDeployArgs(['--version', 'v4', '--from', '01-l1', '--only', '02-l2'])).toThrow(
      /mutually exclusive/,
    );
    expect(() => parseDeployArgs(['--version', 'v4', '--to', '01-l1', '--only', '02-l2'])).toThrow(
      /mutually exclusive/,
    );
  });

  it('rejects an unknown --only / --to step', () => {
    expect(() => parseDeployArgs(['--version', 'v4', '--only', 'bogus'])).toThrow(/unknown --only/);
    expect(() => parseDeployArgs(['--version', 'v4', '--to', 'bogus'])).toThrow(/unknown --to/);
  });

  it('rejects --from after --to in the sequence', () => {
    expect(() => parseDeployArgs(['--version', 'v4', '--from', '05-registry', '--to', '03-enclave-fleet'])).toThrow(
      /comes after --to/,
    );
  });
});

describe('stepsFor', () => {
  it('runs the full sequence on the test envs', () => {
    for (const env of ['local', 'dev', 'staging'] as const) {
      expect(stepsFor(profileFor(env))).toEqual([...STEPS]);
    }
  });
  it('excludes the subsidy-funding and relayer steps on prod but keeps the registry publish and resolver cutover', () => {
    expect(stepsFor(profileFor('prod'))).toEqual([
      'build',
      '01-l1',
      '02-l2',
      '03-enclave-fleet',
      '04-register',
      '05-registry',
      '07-resolver-cutover',
      '09-smoke',
    ]);
  });
});

describe('selectSteps', () => {
  const base = { version: 'v4', plan: false, force: false, yes: false } as const;
  const dev = profileFor('dev');
  const prod = profileFor('prod');
  it('runs the whole sequence by default', () => {
    expect(selectSteps({ ...base }, dev)).toEqual([...STEPS]);
  });
  it('runs from a step to the end', () => {
    expect(selectSteps({ ...base, from: '04-register' }, dev)).toEqual([
      '04-register',
      '05-registry',
      '06-relayer',
      '07-resolver-cutover',
      '08-fund-subsidies',
      '09-smoke',
    ]);
  });
  it('runs from the start through --to (inclusive)', () => {
    expect(selectSteps({ ...base, to: '02-l2' }, dev)).toEqual(['build', '01-l1', '02-l2']);
  });
  it('runs the inclusive range bounded by --from and --to', () => {
    expect(selectSteps({ ...base, from: '03-enclave-fleet', to: '05-registry' }, dev)).toEqual([
      '03-enclave-fleet',
      '04-register',
      '05-registry',
    ]);
  });
  it('runs a single step with --only', () => {
    expect(selectSteps({ ...base, only: '02-l2' }, dev)).toEqual(['02-l2']);
  });
  it('restricts --plan to the dry-runnable steps', () => {
    expect(selectSteps({ ...base, plan: true }, dev)).toEqual([
      'build',
      '01-l1',
      '02-l2',
      '06-relayer',
      '07-resolver-cutover',
      '08-fund-subsidies',
    ]);
  });
  it('narrows --plan to the selected range, not the whole dry-runnable set', () => {
    expect(selectSteps({ ...base, plan: true, to: '02-l2' }, dev)).toEqual(['build', '01-l1', '02-l2']);
    expect(selectSteps({ ...base, plan: true, only: '07-resolver-cutover' }, dev)).toEqual(['07-resolver-cutover']);
  });
  it('rejects --plan on a step with no dry-run', () => {
    expect(() => selectSteps({ ...base, plan: true, only: '04-register' }, dev)).toThrow(/has no dry-run/);
  });
  it('drops steps with no dry-run from a --plan range', () => {
    expect(selectSteps({ ...base, plan: true, from: '03-enclave-fleet', to: '07-resolver-cutover' }, dev)).toEqual([
      '06-relayer',
      '07-resolver-cutover',
    ]);
  });
  it('runs the profile sequence on prod, skipping the excluded steps in ranges', () => {
    expect(selectSteps({ ...base }, prod)).toEqual(stepsFor(prod));
    expect(selectSteps({ ...base, from: '05-registry' }, prod)).toEqual([
      '05-registry',
      '07-resolver-cutover',
      '09-smoke',
    ]);
  });
  it('errors on an explicit --only / --from / --to naming a profile-excluded step', () => {
    expect(() => selectSteps({ ...base, only: '06-relayer' }, prod)).toThrow(/not part of the 'prod'/);
    expect(() => selectSteps({ ...base, only: '08-fund-subsidies' }, prod)).toThrow(/not part of the 'prod'/);
    expect(() => selectSteps({ ...base, from: '08-fund-subsidies' }, prod)).toThrow(/not part of the 'prod'/);
    expect(() => selectSteps({ ...base, to: '06-relayer' }, prod)).toThrow(/not part of the 'prod'/);
  });
});

describe('parseSeedArgs', () => {
  it('collects the seed inputs', () => {
    expect(
      parseSeedArgs(['--version', 'v4', '--aztec-node-url', 'https://n/', '--sponsored-fpc', '0xabc', '--force']),
    ).toEqual({
      version: 'v4',
      aztecNodeUrl: 'https://n/',
      sponsoredFpc: '0xabc',
      rollupVersion: undefined,
      relayerKey: undefined,
      feeJuiceAmount: undefined,
      plan: false,
      force: true,
    });
  });
  it('parses --fee-juice-amount', () => {
    expect(parseSeedArgs(['--version', 'v4', '--fee-juice-amount', '100000000000000000000'])).toMatchObject({
      feeJuiceAmount: '100000000000000000000',
    });
  });
  it('requires --version', () => {
    expect(() => parseSeedArgs(['--aztec-node-url', 'https://n/'])).toThrow(/--version is required/);
  });
});

describe('parseImportArgs', () => {
  it('collects the import inputs', () => {
    expect(parseImportArgs(['--version', 'v4', '--from-env', 'dev', '--from-profile', 'oxide', '--plan'])).toEqual({
      version: 'v4',
      fromEnv: 'dev',
      fromProfile: 'oxide',
      plan: true,
      force: false,
    });
  });
  it('requires --version and --from-env', () => {
    expect(() => parseImportArgs(['--from-env', 'dev'])).toThrow(/--version is required/);
    expect(() => parseImportArgs(['--version', 'v4'])).toThrow(/--from-env is required/);
  });
});

describe('parseTeardownArgs', () => {
  it('defaults complete/yes to false', () => {
    expect(parseTeardownArgs(['--version', 'v4'])).toEqual({ version: 'v4', complete: false, yes: false });
  });
  it('parses --complete and --yes', () => {
    expect(parseTeardownArgs(['--version', 'v4', '--complete', '--yes'])).toEqual({
      version: 'v4',
      complete: true,
      yes: true,
    });
  });
});
