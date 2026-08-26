import { describe, expect, it } from '@jest/globals';

import {
  type EnvironmentDocument,
  MANIFEST_SCHEMA_VERSION,
  type ReleaseArtifacts,
  advanceEnvironment,
  canonicalJson,
  deploymentIdFor,
  emptyEnvironment,
  manifestEncryption,
  manifestKeys,
  releaseFingerprint,
  releaseIdForVersion,
  retireEnvironmentRelease,
} from './env_manifest.js';

const ARTIFACTS: ReleaseArtifacts = {
  l1CreationCodeSha256: {
    portal: '01'.repeat(32),
    pool: '02'.repeat(32),
    depositSubsidyManager: '03'.repeat(32),
    withdrawalSubsidyManager: '04'.repeat(32),
    operationExecutor: '05'.repeat(32),
    firstProverProofSubmitter: '06'.repeat(32),
    fpcFunder: '07'.repeat(32),
  },
  l2: {
    oxideTokenClassId: `0x${'08'.repeat(32)}`,
    oxideTokenArtifactSha256: '09'.repeat(32),
  },
  refundCircuits: {
    frozenNotesVkSha256: '0a'.repeat(32),
    frozenDepositVkSha256: '0b'.repeat(32),
    unprocessedDepositVkSha256: '0c'.repeat(32),
  },
  teeApplicationSha256: '0d'.repeat(32),
};

function environment(): EnvironmentDocument {
  return emptyEnvironment({
    environmentId: 'staging',
    displayName: 'Oxide staging',
    tier: 'testnet',
    now: '2026-08-20T00:00:00.000Z',
  });
}

describe('manifest identity', () => {
  it('pins every object write to an explicit customer-managed key ARN', () => {
    const kmsKeyId = 'arn:aws:kms:us-east-1:936303389581:key/bad029fe-2a6a-4baf-8979-d5860e65a714';
    expect(manifestEncryption(kmsKeyId)).toEqual({
      ServerSideEncryption: 'aws:kms',
      SSEKMSKeyId: kmsKeyId,
      BucketKeyEnabled: true,
    });
    expect(() => manifestEncryption('alias/aws/s3')).toThrow('customer-managed key ARN');
  });

  it('normalizes CLI versions to release IDs and produces the three publication keys', () => {
    expect(releaseIdForVersion('v4')).toBe('oxide-v4');
    expect(releaseIdForVersion('oxide-v4')).toBe('oxide-v4');
    expect(manifestKeys('staging', 'oxide-v4', 'staging-oxide-v4-20260825t040735068z')).toEqual({
      release: 'releases/oxide-v4.json',
      deployment: 'environments/staging/deployments/staging-oxide-v4-20260825t040735068z.json',
      environment: 'environments/staging/environment.json',
    });
  });

  it('builds a stable deployment ID from the publication timestamp', () => {
    expect(deploymentIdFor('staging', 'oxide-v4', '2026-08-25T04:07:35.068Z')).toBe(
      'staging-oxide-v4-20260825t040735068z',
    );
  });

  it('fingerprints artifact content independently of object insertion order', () => {
    const reordered = JSON.parse(canonicalJson(ARTIFACTS)) as ReleaseArtifacts;
    expect(releaseFingerprint(reordered)).toBe(releaseFingerprint(ARTIFACTS));
    expect(releaseFingerprint({ ...ARTIFACTS, teeApplicationSha256: 'ff'.repeat(32) })).not.toBe(
      releaseFingerprint(ARTIFACTS),
    );
  });
});

describe('environment index transitions', () => {
  it('moves the prior current deployment into history on every new apply', () => {
    const first = advanceEnvironment(
      environment(),
      'oxide-v1',
      'staging-oxide-v1-20260820t090000000z',
      '2026-08-20T09:00:00.000Z',
    );
    const second = advanceEnvironment(
      first,
      'oxide-v1',
      'staging-oxide-v1-20260825t040735068z',
      '2026-08-25T04:07:35.068Z',
    );
    expect(second.current['oxide-v1']).toBe('staging-oxide-v1-20260825t040735068z');
    expect(second.history['oxide-v1']).toEqual(['staging-oxide-v1-20260820t090000000z']);
  });

  it('is idempotent for the same deployment and preserves unrelated releases', () => {
    const original: EnvironmentDocument = {
      ...environment(),
      current: {
        'oxide-v1': 'staging-oxide-v1-20260825t040735068z',
        'oxide-v2': 'staging-oxide-v2-20261001t100000000z',
      },
      history: { 'oxide-v1': [], 'oxide-v2': [] },
    };
    expect(
      advanceEnvironment(original, 'oxide-v1', 'staging-oxide-v1-20260825t040735068z', '2026-08-25T04:08:00.000Z'),
    ).toBe(original);
  });

  it('retires only a release current and preserves its immutable deployment history', () => {
    const original: EnvironmentDocument = {
      ...environment(),
      current: {
        'oxide-v1': 'staging-oxide-v1-20260825t040735068z',
        'oxide-v2': 'staging-oxide-v2-20261001t100000000z',
      },
      history: { 'oxide-v1': ['staging-oxide-v1-20260820t090000000z'], 'oxide-v2': [] },
    };
    const retired = retireEnvironmentRelease(original, 'oxide-v1', '2026-10-02T00:00:00.000Z');
    expect(retired.current).toEqual({ 'oxide-v2': 'staging-oxide-v2-20261001t100000000z' });
    expect(retired.history['oxide-v1']).toEqual([
      'staging-oxide-v1-20260825t040735068z',
      'staging-oxide-v1-20260820t090000000z',
    ]);
    expect(retireEnvironmentRelease(retired, 'oxide-v1', '2026-10-03T00:00:00.000Z')).toBe(retired);
  });

  it('creates a schema-v4 empty index', () => {
    expect(environment().schemaVersion).toBe(MANIFEST_SCHEMA_VERSION);
    expect(environment().current).toEqual({});
  });
});
