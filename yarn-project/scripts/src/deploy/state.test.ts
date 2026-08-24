import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

describe('state.sh', () => {
  let fixture: string;
  let script: string;
  let bin: string;
  let log: string;
  let counter: string;

  beforeEach(() => {
    fixture = mkdtempSync(path.join(tmpdir(), 'oxide-state-'));
    bin = path.join(fixture, 'bin');
    log = path.join(fixture, 'aws.log');
    counter = path.join(fixture, 'head.count');
    mkdirSync(path.join(fixture, 'deploy', 'util'), { recursive: true });
    mkdirSync(path.join(fixture, 'infra', 'world'), { recursive: true });
    mkdirSync(bin);
    script = path.join(fixture, 'deploy', 'state.sh');
    copyFileSync(path.join(REPO_ROOT, 'deploy', 'state.sh'), script);
    copyFileSync(
      path.join(REPO_ROOT, 'deploy', 'util', 'environment.sh'),
      path.join(fixture, 'deploy', 'util', 'environment.sh'),
    );
    chmodSync(script, 0o755);
    writeFileSync(path.join(fixture, 'infra', 'world', 'deploy.yaml'), 'fixture: true\n');

    const aws = path.join(bin, 'aws');
    writeFileSync(
      aws,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STUB_LOG"
if [ "\${1:-}" = sts ]; then echo "$STUB_ACTUAL_ACCOUNT"; exit 0; fi
if [ "\${1:-} \${2:-}" = 's3api head-bucket' ]; then
  count=0; [ ! -f "$STUB_COUNTER" ] || count="$(<"$STUB_COUNTER")"; count=$((count + 1)); printf '%s' "$count" > "$STUB_COUNTER"
  case "$STUB_HEAD_MODE" in exists) exit 0 ;; race) [ "$count" -ge 2 ] && exit 0 || exit 1 ;; *) exit 1 ;; esac
fi
if [ "\${1:-} \${2:-}" = 's3api create-bucket' ]; then [ "$STUB_CREATE_OK" = true ] && exit 0 || exit 1; fi
exit 0
`,
    );
    chmodSync(aws, 0o755);
  });

  afterEach(() => rmSync(fixture, { recursive: true, force: true }));

  const run = (overrides: Record<string, string> = {}) => {
    const account = overrides.STUB_EXPECTED_ACCOUNT ?? '123456789012';
    const region = overrides.STUB_REGION ?? 'us-east-1';
    writeFileSync(
      path.join(fixture, 'infra', 'environments.yaml'),
      `schema_version: 1
github_oidc_defaults:
  url: https://token.actions.githubusercontent.com
  audiences: [sts.amazonaws.com]
  thumbprints: [6938fd4d98bab03faadb97b34396831e3780aea1]
environments:
  staging:
    tier: testnet
    aws:
      account_id: "${account}"
      region: ${region}
      organization_id: o-1234567890
      require_default_vpc: true
      operator_principal_arns: ["arn:aws:iam::${account}:role/operator"]
      github_oidc: {}
    lifecycle: {ephemeral: false, allow_automated_destroy: false}
    chain: {l1_chain_id: "11155111"}
    network_access: {allowed_ssh_cidr: 0.0.0.0/0, account_public_cidr: 0.0.0.0/0}
    key_policy: {step_up_mechanism: none}
    public_edge: {enabled: false}
`,
    );
    return spawnSync(script, [], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        ENV_NAME: 'staging',
        STUB_EXPECTED_ACCOUNT: '123456789012',
        STUB_ACTUAL_ACCOUNT: '123456789012',
        STUB_REGION: 'us-east-1',
        STUB_HEAD_MODE: 'exists',
        STUB_CREATE_OK: 'true',
        STUB_LOG: log,
        STUB_COUNTER: counter,
        ...overrides,
      },
    });
  };

  const calls = () => readFileSync(log, 'utf8').trim().split('\n');

  it('converges every security control even when the bucket exists', () => {
    const result = run();
    expect(result.status).toBe(0);
    expect(calls().join('\n')).toContain('put-public-access-block');
    expect(calls().join('\n')).toContain('put-bucket-ownership-controls');
    expect(calls().join('\n')).toContain('put-bucket-versioning');
    expect(calls().join('\n')).toContain('put-bucket-encryption');
  });

  it('omits the location constraint in us-east-1', () => {
    expect(run({ STUB_HEAD_MODE: 'missing' }).status).toBe(0);
    const create = calls().find(call => call.startsWith('s3api create-bucket'))!;
    expect(create).not.toContain('create-bucket-configuration');
  });

  it('uses the mapped region as the location constraint elsewhere', () => {
    expect(run({ STUB_HEAD_MODE: 'missing', STUB_REGION: 'eu-west-2' }).status).toBe(0);
    expect(calls().find(call => call.startsWith('s3api create-bucket'))).toContain('LocationConstraint=eu-west-2');
  });

  it('accepts a concurrent creator only after the bucket becomes visible', () => {
    const result = run({ STUB_HEAD_MODE: 'race', STUB_CREATE_OK: 'false' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('another operator created it');
  });

  it('fails when create fails and the bucket remains absent', () => {
    const result = run({ STUB_HEAD_MODE: 'missing', STUB_CREATE_OK: 'false' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('creation failed and it still does not exist');
  });

  it('guards the account before any S3 mutation', () => {
    const result = run({ STUB_ACTUAL_ACCOUNT: '999999999999' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('account guard');
    expect(calls().some(call => call.startsWith('s3api '))).toBe(false);
  });

  it('contains no state deletion path', () => {
    expect(readFileSync(script, 'utf8')).not.toMatch(/delete-bucket|remove-bucket|\bdestroy\b.*s3api/);
  });
});
