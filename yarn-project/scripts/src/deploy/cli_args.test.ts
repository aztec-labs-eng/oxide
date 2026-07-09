import { describe, expect, it } from '@jest/globals';

import {
  STEPS,
  parseDeployArgs,
  parseImportArgs,
  parseSeedArgs,
  parseTeardownArgs,
  requireVersionLabel,
  selectSteps,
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
    expect(parseDeployArgs(['--version', 'v4', '--from', '03-enclave', '--force', '--yes'])).toMatchObject({
      from: '03-enclave',
      force: true,
      yes: true,
    });
  });

  it('parses --to', () => {
    expect(parseDeployArgs(['--version', 'v4', '--to', '05-registry'])).toMatchObject({ to: '05-registry' });
  });

  it('parses --from with --to', () => {
    expect(parseDeployArgs(['--version', 'v4', '--from', '03-enclave', '--to', '05-registry'])).toMatchObject({
      from: '03-enclave',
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
    expect(() => parseDeployArgs(['--version', 'v4', '--from', '05-registry', '--to', '03-enclave'])).toThrow(
      /comes after --to/,
    );
  });
});

describe('selectSteps', () => {
  const base = { version: 'v4', plan: false, force: false, yes: false } as const;
  it('runs the whole sequence by default', () => {
    expect(selectSteps({ ...base })).toEqual([...STEPS]);
  });
  it('runs from a step to the end', () => {
    expect(selectSteps({ ...base, from: '04-register' })).toEqual([
      '04-register',
      '05-registry',
      '06-relayer',
      '07-resolver-cutover',
      '08-smoke',
    ]);
  });
  it('runs from the start through --to (inclusive)', () => {
    expect(selectSteps({ ...base, to: '02-l2' })).toEqual(['build', '01-l1', '02-l2']);
  });
  it('runs the inclusive range bounded by --from and --to', () => {
    expect(selectSteps({ ...base, from: '03-enclave', to: '05-registry' })).toEqual([
      '03-enclave',
      '04-register',
      '05-registry',
    ]);
  });
  it('runs a single step with --only', () => {
    expect(selectSteps({ ...base, only: '02-l2' })).toEqual(['02-l2']);
  });
  it('restricts --plan to the dry-runnable steps', () => {
    expect(selectSteps({ ...base, plan: true })).toEqual(['build', '01-l1', '02-l2']);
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
      plan: false,
      force: true,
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
