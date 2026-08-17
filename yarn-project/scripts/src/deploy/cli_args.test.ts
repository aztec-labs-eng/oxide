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
    expect(parseDeployArgs(['--version', 'v4', '--to', '07-publish'])).toMatchObject({ to: '07-publish' });
  });

  it('parses --from with --to', () => {
    expect(parseDeployArgs(['--version', 'v4', '--from', '03-enclave-fleet', '--to', '07-publish'])).toMatchObject({
      from: '03-enclave-fleet',
      to: '07-publish',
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
    expect(() => parseDeployArgs(['--version', 'v4', '--from', '07-publish', '--to', '03-enclave-fleet'])).toThrow(
      /comes after --to/,
    );
  });
});

describe('stepsFor', () => {
  it('runs the full sequence on the test envs', () => {
    for (const env of ['dev', 'staging'] as const) {
      expect(stepsFor(profileFor(env))).toEqual([...STEPS]);
    }
  });
  it('excludes only the subsidy funding on prod — it owns no token to mint', () => {
    expect(stepsFor(profileFor('prod'))).toEqual([
      'build',
      '01-l1',
      '02-l2',
      '03-enclave-fleet',
      '04-register',
      '06-smoke',
      '07-publish',
    ]);
  });

  it('never puts an outward-facing step in the version sequence', () => {
    for (const env of ['dev', 'staging', 'prod'] as const) {
      const steps = stepsFor(profileFor(env)) as string[];
      expect(steps).not.toContain('06-relayer');
      expect(steps).not.toContain('07-resolver-cutover');
    }
  });

  it('smoke-tests the version before publishing it', () => {
    const steps = stepsFor(profileFor('prod'));
    expect(steps.indexOf('06-smoke')).toBeLessThan(steps.indexOf('07-publish'));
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
      '05-fund-subsidies',
      '06-smoke',
      '07-publish',
    ]);
  });
  it('runs from the start through --to (inclusive)', () => {
    expect(selectSteps({ ...base, to: '02-l2' }, dev)).toEqual(['build', '01-l1', '02-l2']);
  });
  it('runs the inclusive range bounded by --from and --to', () => {
    expect(selectSteps({ ...base, from: '03-enclave-fleet', to: '05-fund-subsidies' }, dev)).toEqual([
      '03-enclave-fleet',
      '04-register',
      '05-fund-subsidies',
    ]);
  });
  it('runs a single step with --only', () => {
    expect(selectSteps({ ...base, only: '02-l2' }, dev)).toEqual(['02-l2']);
  });
  it('restricts --plan to the dry-runnable steps', () => {
    expect(selectSteps({ ...base, plan: true }, dev)).toEqual(['build', '01-l1', '02-l2', '05-fund-subsidies']);
  });
  it('narrows --plan to the selected range, not the whole dry-runnable set', () => {
    expect(selectSteps({ ...base, plan: true, to: '02-l2' }, dev)).toEqual(['build', '01-l1', '02-l2']);
    expect(selectSteps({ ...base, plan: true, only: '05-fund-subsidies' }, dev)).toEqual(['05-fund-subsidies']);
  });
  it('rejects --plan on a step with no dry-run', () => {
    expect(() => selectSteps({ ...base, plan: true, only: '04-register' }, dev)).toThrow(/has no dry-run/);
  });
  it('drops steps with no dry-run from a --plan range', () => {
    expect(selectSteps({ ...base, plan: true, from: '03-enclave-fleet', to: '06-smoke' }, dev)).toEqual([
      '05-fund-subsidies',
    ]);
  });
  it('runs the profile sequence on prod, skipping the excluded steps in ranges', () => {
    expect(selectSteps({ ...base }, prod)).toEqual(stepsFor(prod));
    expect(selectSteps({ ...base, from: '04-register' }, prod)).toEqual(['04-register', '06-smoke', '07-publish']);
  });
  it('errors on an explicit --only / --from / --to naming a profile-excluded step', () => {
    expect(() => selectSteps({ ...base, only: '05-fund-subsidies' }, prod)).toThrow(/not part of the 'prod'/);
    expect(() => selectSteps({ ...base, from: '05-fund-subsidies' }, prod)).toThrow(/not part of the 'prod'/);
    expect(() => selectSteps({ ...base, to: '05-fund-subsidies' }, prod)).toThrow(/not part of the 'prod'/);
  });
});

describe('parseSeedArgs', () => {
  it('collects the seed inputs', () => {
    expect(
      parseSeedArgs(['--version', 'v4', '--aztec-node-url', 'https://n/', '--fee-juice-amount', '42', '--force']),
    ).toEqual({
      version: 'v4',
      aztecNodeUrl: 'https://n/',
      rollupVersion: undefined,
      feeJuiceAmount: '42',
      plan: false,
      force: true,
    });
  });
  it('parses --fee-juice-amount', () => {
    expect(parseSeedArgs(['--version', 'v4', '--fee-juice-amount', '100000000000000000000'])).toMatchObject({
      feeJuiceAmount: '100000000000000000000',
    });
  });
  it('parses --fpc-beneficiary', () => {
    const value = `0x${'11'.repeat(32)}`;
    expect(parseSeedArgs(['--version', 'v4', '--fpc-beneficiary', value])).toMatchObject({ fpcBeneficiary: value });
  });
  it('requires --version', () => {
    expect(() => parseSeedArgs(['--aztec-node-url', 'https://n/'])).toThrow(/--version is required/);
  });
});

describe('parseImportArgs', () => {
  it('collects the import inputs', () => {
    expect(
      parseImportArgs(['--version', 'v4', '--from-env', 'dev', '--from-profile', 'oxide', '--plan']),
    ).toEqual({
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
