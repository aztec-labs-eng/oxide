import { describe, expect, it } from '@jest/globals';

import {
  STEPS,
  parseDeployArgs,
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

  it('requires --version', () => {
    expect(() => parseDeployArgs([])).toThrow(/--version is required/);
  });

  it('rejects --from and --only together', () => {
    expect(() => parseDeployArgs(['--version', 'v4', '--from', '01-l1', '--only', '02-l2'])).toThrow(
      /mutually exclusive/,
    );
  });

  it('rejects an unknown --only step', () => {
    expect(() => parseDeployArgs(['--version', 'v4', '--only', 'bogus'])).toThrow(/unknown --only/);
  });
});

describe('selectSteps', () => {
  const base = { version: 'v4', plan: false, force: false, yes: false } as const;
  it('runs the whole sequence by default', () => {
    expect(selectSteps({ ...base })).toEqual([...STEPS]);
  });
  it('runs from a step to the end', () => {
    expect(selectSteps({ ...base, from: '04-register' })).toEqual(['04-register', '05-registry', '06-smoke']);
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
      plan: false,
      force: true,
    });
  });
  it('requires --version', () => {
    expect(() => parseSeedArgs(['--aztec-node-url', 'https://n/'])).toThrow(/--version is required/);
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
