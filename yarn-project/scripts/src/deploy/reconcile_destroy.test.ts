/* eslint-disable camelcase -- Terraform plan JSON and AWS resource fields are snake_case. */
import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DESTROY_RECONCILE_TARGETS } from './reconcile_destroy.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const VALIDATOR = path.join(REPO_ROOT, 'deploy', 'util', 'reconcile-destroy-plan.jq');

interface Change {
  address: string;
  type: string;
  change: {
    actions: string[];
    before: Record<string, unknown>;
    after: Record<string, unknown>;
    after_unknown?: Record<string, unknown>;
  };
}

function update(type: string, key: string, before: unknown, after: unknown): Change {
  return {
    address: `${type}.test`,
    type,
    change: { actions: ['update'], before: { [key]: before }, after: { [key]: after }, after_unknown: {} },
  };
}

function violations(resourceChanges: Change[]): unknown[] {
  const result = spawnSync('jq', ['-f', VALIDATOR], {
    input: JSON.stringify({ resource_changes: resourceChanges }),
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout) as unknown[];
}

describe('destroy-protection reconciliation', () => {
  it('targets only the seven Terraform states containing ephemeral safety controls', () => {
    expect(DESTROY_RECONCILE_TARGETS).toEqual([
      ['world', 'pre'],
      ['protocol', '20-platform'],
      ['protocol', '20-tee-fleet'],
      ['resolver', '00-core'],
      ['resolver', '20-edge'],
      ['resolver', '20-data'],
      ['relayer', 'bootstrap'],
    ]);
  });

  it('accepts every supported safety setting in its ephemeral direction', () => {
    expect(
      violations([
        update('aws_ecr_repository', 'force_delete', false, true),
        update('aws_s3_bucket', 'force_destroy', false, true),
        update('aws_db_instance', 'deletion_protection', true, false),
        update('aws_db_instance', 'skip_final_snapshot', false, true),
        update('aws_db_instance', 'final_snapshot_identifier', 'final', null),
        update('aws_dynamodb_table', 'deletion_protection_enabled', true, false),
        update('aws_secretsmanager_secret', 'recovery_window_in_days', 30, 0),
        update('aws_kms_key', 'deletion_window_in_days', 30, 7),
      ]),
    ).toEqual([]);
  });

  it.each([
    [
      'create',
      {
        ...update('aws_s3_bucket', 'force_destroy', false, true),
        change: { actions: ['create'], before: {}, after: { force_destroy: true } },
      },
    ],
    ['wrong direction', update('aws_ecr_repository', 'force_delete', true, false)],
    ['unrelated field', update('aws_db_instance', 'engine_version', '16.1', '16.2')],
    [
      'unknown target',
      {
        ...update('aws_kms_key', 'deletion_window_in_days', 30, 7),
        change: {
          ...update('aws_kms_key', 'deletion_window_in_days', 30, 7).change,
          after_unknown: { deletion_window_in_days: true },
        },
      },
    ],
  ])('rejects %s changes', (_name, change) => {
    expect(violations([change as Change])).toHaveLength(1);
  });
});
