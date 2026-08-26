import { profileFor } from '@oxide/deploy-lib/env_profile.js';

import { describe, expect, it } from '@jest/globals';

import {
  STEPS,
  parseDeployArgs,
  parseImportArgs,
  parseRegistrarArgs,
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
      only: undefined,
      plan: false,
      force: false,
      yes: false,
    });
  });

  it('parses --only / --plan / --force / --yes', () => {
    expect(parseDeployArgs(['--version', 'v4', '--only', 'enclave-fleet', '--force', '--yes'])).toMatchObject({
      only: 'enclave-fleet',
      force: true,
      yes: true,
    });
  });

  it('sends --from and --to to the orchestrator, which owns resuming now', () => {
    expect(() => parseDeployArgs(['--version', 'v4', '--from', 'portal-contracts'])).toThrow(/oxide env apply/);
    expect(() => parseDeployArgs(['--version', 'v4', '--to', 'l2-contracts'])).toThrow(/oxide env apply/);
  });

  it('rejects an unknown --only step', () => {
    expect(() => parseDeployArgs(['--version', 'v4', '--only', 'nope'])).toThrow(/unknown --only/);
  });
});

describe('parseRegistrarArgs', () => {
  it('requires a version and accepts non-interactive approval', () => {
    expect(parseRegistrarArgs(['--version', 'v4', '--yes'])).toEqual({ version: 'v4', yes: true });
    expect(() => parseRegistrarArgs([])).toThrow(/--version is required/);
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
      'portal-contracts',
      'l2-contracts',
      'enclave-fleet',
      'fleet-launch',
      'smoke',
    ]);
  });

  it('never puts an outward-facing step in the version sequence', () => {
    for (const env of ['dev', 'staging', 'prod'] as const) {
      const steps = stepsFor(profileFor(env)) as string[];
      expect(steps).not.toContain('06-relayer');
      expect(steps).not.toContain('07-resolver-cutover');
    }
  });

  it('leaves manifest publication to the environment coordinator', () => {
    for (const env of ['dev', 'staging', 'prod'] as const) {
      const steps = stepsFor(profileFor(env)) as readonly string[];
      expect(steps).not.toContain('publish-version');
      expect(steps.at(-1)).toBe('smoke');
    }
  });
});

describe('selectSteps', () => {
  const base = { version: 'v4', plan: false, force: false, yes: false } as const;
  const dev = profileFor('dev');
  const prod = profileFor('prod');
  it('runs the whole sequence by default', () => {
    expect(selectSteps({ ...base }, dev)).toEqual([...STEPS]);
  });
  it('runs a single step with --only', () => {
    expect(selectSteps({ ...base, only: 'l2-contracts' }, dev)).toEqual(['l2-contracts']);
  });
  it('restricts --plan to the dry-runnable steps', () => {
    expect(selectSteps({ ...base, plan: true }, dev)).toEqual(['portal-contracts', 'l2-contracts', 'fund-subsidies']);
  });
  it('rejects --plan on a step with no dry-run', () => {
    expect(() => selectSteps({ ...base, plan: true, only: 'fleet-launch' }, dev)).toThrow(/has no dry-run/);
  });
  it('runs the profile sequence on prod', () => {
    expect(selectSteps({ ...base }, prod)).toEqual(stepsFor(prod));
  });
  it('errors on an explicit --only naming a profile-excluded step', () => {
    expect(() => selectSteps({ ...base, only: 'fund-subsidies' }, prod)).toThrow(/not part of the 'prod'/);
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
    expect(parseTeardownArgs(['--version', 'v4'])).toEqual({
      version: 'v4',
      complete: false,
      environmentDestroy: false,
      yes: false,
    });
  });
  it('parses --complete and --yes', () => {
    expect(parseTeardownArgs(['--version', 'v4', '--complete', '--yes'])).toEqual({
      version: 'v4',
      complete: true,
      environmentDestroy: false,
      yes: true,
    });
  });
  it('reserves --environment-destroy for complete environment retirement', () => {
    expect(() => parseTeardownArgs(['--version', 'v4', '--environment-destroy'])).toThrow(/requires --complete/);
    expect(parseTeardownArgs(['--version', 'v4', '--complete', '--environment-destroy'])).toMatchObject({
      complete: true,
      environmentDestroy: true,
    });
  });
});
