import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';

import { describe, expect, it } from '@jest/globals';

import {
  STEPS,
  parseDeployArgs,
  parseImportArgs,
  parseSeedArgs,
  parseTeardownArgs,
  rejectUnknownFlags,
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
  it('accepts historical L2 artifacts for the import path', () => {
    expect(
      parseDeployArgs([
        '--version',
        'v9',
        '--only',
        '02-l2',
        '--import-l2-token-artifact',
        '/tmp/token.json',
        '--import-l2-broadcaster-artifact',
        '/tmp/broadcaster.json',
      ]),
    ).toMatchObject({ version: 'v9', only: '02-l2' });
  });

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
    expect(parseDeployArgs(['--version', 'v4', '--to', '05-manifest'])).toMatchObject({ to: '05-manifest' });
  });

  it('parses --from with --to', () => {
    expect(parseDeployArgs(['--version', 'v4', '--from', '03-enclave-fleet', '--to', '05-manifest'])).toMatchObject({
      from: '03-enclave-fleet',
      to: '05-manifest',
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
    expect(() => parseDeployArgs(['--version', 'v4', '--from', '05-manifest', '--to', '03-enclave-fleet'])).toThrow(
      /comes after --to/,
    );
  });
});

describe('stepsFor', () => {
  it('runs the full sequence on the test envs', () => {
    for (const deploymentEnv of ['dev', 'staging'] as const) {
      expect(stepsFor(profileFor(deploymentEnv))).toEqual([...STEPS]);
    }
  });
  it('excludes the subsidy-funding and relayer steps on prod but keeps the manifest publish and resolver cutover', () => {
    expect(stepsFor(profileFor('prod'))).toEqual([
      'build',
      '01-l1',
      '02-l2',
      '03-enclave-fleet',
      '04-register',
      '05-manifest',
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
      '05-manifest',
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
    expect(selectSteps({ ...base, from: '03-enclave-fleet', to: '05-manifest' }, dev)).toEqual([
      '03-enclave-fleet',
      '04-register',
      '05-manifest',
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
      '05-manifest',
      '06-relayer',
      '07-resolver-cutover',
      '08-fund-subsidies',
    ]);
  });
  it('narrows --plan to the selected range, not the whole dry-runnable set', () => {
    expect(selectSteps({ ...base, plan: true, to: '02-l2' }, dev)).toEqual(['build', '01-l1', '02-l2']);
    expect(selectSteps({ ...base, plan: true, only: '07-resolver-cutover' }, dev)).toEqual(['07-resolver-cutover']);
  });
  it('accepts --plan on 05-manifest (a real dry run)', () => {
    expect(selectSteps({ ...base, plan: true, only: '05-manifest' }, dev)).toEqual(['05-manifest']);
  });

  it('rejects --plan on a step with no dry-run', () => {
    expect(() => selectSteps({ ...base, plan: true, only: '04-register' }, dev)).toThrow(/has no dry-run/);
  });
  it('drops steps with no dry-run from a --plan range', () => {
    expect(selectSteps({ ...base, plan: true, from: '03-enclave-fleet', to: '07-resolver-cutover' }, dev)).toEqual([
      '05-manifest',
      '06-relayer',
      '07-resolver-cutover',
    ]);
  });
  it('runs the profile sequence on prod, skipping the excluded steps in ranges', () => {
    expect(selectSteps({ ...base }, prod)).toEqual(stepsFor(prod));
    expect(selectSteps({ ...base, from: '05-manifest' }, prod)).toEqual([
      '05-manifest',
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
      parseSeedArgs(['--version', 'v4', '--aztec-node-url', 'https://n/', '--fee-juice-amount', '42', '--force']),
    ).toEqual({
      version: 'v4',
      aztecNodeUrl: 'https://n/',
      rollupVersion: undefined,
      relayerKey: undefined,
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
  it('parses the --claim-fpc-* flags', () => {
    expect(
      parseSeedArgs([
        '--version',
        'v4',
        '--claim-fpc-class-id',
        '0x01',
        '--claim-fpc-password-hash',
        '0x02',
        '--claim-fpc-salt',
        '0x03',
      ]),
    ).toMatchObject({ claimFpcClassId: '0x01', claimFpcPasswordHash: '0x02', claimFpcSalt: '0x03' });
  });
  it('parses --swap-escrow-factory', () => {
    expect(parseSeedArgs(['--version', 'v4', '--swap-escrow-factory', `0x${'ab'.repeat(20)}`])).toMatchObject({
      swapEscrowFactory: `0x${'ab'.repeat(20)}`,
    });
  });
  it('requires --version', () => {
    expect(() => parseSeedArgs(['--aztec-node-url', 'https://n/'])).toThrow(/--version is required/);
  });
});

describe('parseImportArgs', () => {
  it('collects the import inputs', () => {
    expect(
      parseImportArgs(['--version', 'v4', '--from-deployment-env', 'dev', '--from-profile', 'oxide', '--plan']),
    ).toEqual({
      version: 'v4',
      fromEnv: 'dev',
      fromProfile: 'oxide',
      plan: true,
      force: false,
    });
  });
  it('requires --version and --from-deployment-env', () => {
    expect(() => parseImportArgs(['--from-deployment-env', 'dev'])).toThrow(/--version is required/);
    expect(() => parseImportArgs(['--version', 'v4'])).toThrow(/--from-deployment-env is required/);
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

describe('rejectUnknownFlags', () => {
  it('refuses a retired or misspelled flag before any step runs, and accepts every deploy flag', () => {
    for (const flag of ['--legacy', '--backfill', '--plna']) {
      expect(() => parseDeployArgs(['--deployment-env', 'dev', '--version', 'v2', flag])).toThrow(
        new RegExp(`unknown flag ${flag}`),
      );
    }
    const stepFlags = [
      ['--pricing-config', 'deploy/pricing/prod.json'],
      ['--verify'],
      ['--role', 'relayer'],
      ['--key', 'dev.v4.json'],
      ['--bucket', 'oxide-deployment-env-manifest-dev'],
      ['--cloudfront-distribution-id', 'E123'],
      ['--git-sha', 'a'.repeat(40)],
      ['--frozen-notes-refund-vk-sha256', 'c'.repeat(64)],
      ['--frozen-deposit-refund-vk-sha256', 'd'.repeat(64)],
      ['--unprocessed-deposit-refund-vk-sha256', 'e'.repeat(64)],
      ['--preserve-legacy-settlement', 'v1'],
      ['--preserve-legacy-registrations', '0x' + '3'.repeat(40)],
      ['--retire-legacy-registrations', '0x' + '3'.repeat(40)],
      ['--patch-endpoints'],
      ['--remove', '0x' + '2'.repeat(40)],
    ];
    for (const extra of stepFlags) {
      expect(() => parseDeployArgs(['--deployment-env', 'dev', '--version', 'v2', ...extra])).not.toThrow();
    }
    expect(() => rejectUnknownFlags(['--deployment-env=dev', '--plan'])).not.toThrow();
    expect(
      parseDeployArgs(['--deployment-env', 'dev', '--version', 'v2', '--only', '05-manifest', '--plan']).plan,
    ).toBe(true);
  });
});
