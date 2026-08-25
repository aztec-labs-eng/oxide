import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { clearLoadedEnvironment, loadDeploymentEnvFile } from './env_file.js';

describe('strict env-file parser', () => {
  let fixture: string;
  let envFile: string;
  let loaded = new Set<string>();

  beforeEach(() => {
    fixture = mkdtempSync(path.join(tmpdir(), 'oxide-env-file-'));
    envFile = path.join(fixture, '.env.staging');
  });

  afterEach(() => {
    clearLoadedEnvironment(loaded);
    rmSync(fixture, { recursive: true, force: true });
  });

  const run = (body: string, mode = 0o600) => {
    writeFileSync(envFile, body, { mode });
    chmodSync(envFile, mode);
    loaded = loadDeploymentEnvFile(envFile);
  };

  it('accepts comments, blank optional values, and inert quoting', () => {
    run('# comment\nAWS_PROFILE=oxide-staging\nDEPLOY_VERSION="v7"\nFUNDER_KEY=\n');
    expect(process.env.AWS_PROFILE).toBe('oxide-staging');
    expect(process.env.DEPLOY_VERSION).toBe('v7');
    expect(process.env.FUNDER_KEY).toBe('');
  });

  it.each([
    ['duplicate keys', 'AWS_PROFILE=a\nAWS_PROFILE=b\n', /duplicate key/],
    ['unknown keys', 'NOT_ALLOWED=value\n', /unknown key/],
    ['export syntax', 'export AWS_PROFILE=value\n', /export is not allowed/],
    ['command substitution', 'AWS_PROFILE=$(id)\n', /shell expansion/],
    ['backticks', 'AWS_PROFILE=`id`\n', /shell expansion/],
    ['interpolation', 'AWS_PROFILE=$USER\n', /shell expansion/],
    ['malformed quotes', 'AWS_PROFILE="unterminated\n', /malformed quoting/],
  ])('rejects %s without evaluating it', (_name, body, error) => {
    expect(() => run(body)).toThrow(error);
  });

  it('rejects group/world-readable files', () => {
    expect(() => run('AWS_PROFILE=value\nDEPLOY_VERSION=v1\n', 0o644)).toThrow(/chmod 600/);
  });

  it('never prints a parsed secret value in diagnostics', () => {
    const secret = `0x${'ab'.repeat(32)}`;
    try {
      run(`FUNDER_KEY=${secret}\nDEPLOY_VERSION=INVALID!\n`);
      throw new Error('expected parsing to fail');
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });
});
