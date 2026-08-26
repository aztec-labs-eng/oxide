import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

describe('the Bash oxide dispatcher', () => {
  let fixture: string;
  let oxide: string;

  beforeEach(() => {
    fixture = mkdtempSync(path.join(tmpdir(), 'oxide-dispatcher-'));
    const deploy = path.join(fixture, 'deploy');
    mkdirSync(path.join(deploy, 'build'), { recursive: true });
    mkdirSync(path.join(deploy, 'util'), { recursive: true });
    mkdirSync(path.join(fixture, 'infra'), { recursive: true });
    oxide = path.join(deploy, 'oxide');
    copyFileSync(path.join(REPO_ROOT, 'deploy', 'oxide'), oxide);
    copyFileSync(path.join(REPO_ROOT, 'deploy', 'util', 'environment.sh'), path.join(deploy, 'util', 'environment.sh'));
    copyFileSync(path.join(REPO_ROOT, 'infra', 'environments.yaml'), path.join(fixture, 'infra', 'environments.yaml'));
    chmodSync(oxide, 0o755);
    for (const name of ['state.sh', 'prerequisites.sh', 'bootstrap.sh', 'secrets.sh', 'protocol-contracts.sh']) {
      const target = path.join(deploy, name);
      writeFileSync(target, '#!/usr/bin/env bash\nprintf "%s|%s|%s\\n" "$(basename "$0")" "$ENV_NAME" "$*"\n');
      chmodSync(target, 0o755);
    }
    const build = path.join(deploy, 'build', 'repo.sh');
    writeFileSync(build, '#!/usr/bin/env bash\necho BUILD >&2\n');
    chmodSync(build, 0o755);
    const publishAmi = path.join(deploy, 'build', 'remote', 'publish-ami.sh');
    mkdirSync(path.dirname(publishAmi), { recursive: true });
    writeFileSync(publishAmi, '#!/usr/bin/env bash\nprintf "publish-ami|%s|%s\\n" "$ENV_NAME" "$*"\n');
    chmodSync(publishAmi, 0o755);
  });

  afterEach(() => rmSync(fixture, { recursive: true, force: true }));

  const run = (...args: string[]) =>
    spawnSync(oxide, args, { encoding: 'utf8', env: { ...process.env, ENV_NAME: '' } });

  it('routes state provisioning directly to its cold-Bash script', () => {
    const result = run('state', 'provision', '--env', 'staging');
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('state.sh|staging|');
    expect(result.stderr).not.toContain('BUILD');
  });

  it('routes account-level builder publication without the compiled CLI', () => {
    const result = run('builder', 'publish-ami', '--env', 'staging', '--yes');
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('publish-ami|staging|--kind remote-builder --yes');
    expect(result.stderr).not.toContain('BUILD');
  });

  it('routes shared TEE-host AMI publication outside the environment graph', () => {
    const result = run('builder', 'publish-tee-host-ami', '--env', 'staging', '--yes');
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('publish-ami|staging|--kind tee-host --yes');
    expect(result.stderr).not.toContain('BUILD');
  });

  it('exposes prerequisite convergence without separate DNS or certificate commands', () => {
    expect(run('prerequisites', 'check', '--env', 'staging', '--json').stdout.trim()).toBe(
      'prerequisites.sh|staging|check --json',
    );
    expect(run('prerequisites', 'provision', '--only', 'dns', '--env', 'staging').stdout.trim()).toBe(
      'prerequisites.sh|staging|provision --only dns',
    );
    expect(run('dns', 'provision', '--env', 'staging').stderr).toContain("unknown command 'dns'");
    expect(run('certificate', 'provision', '--env', 'staging').stderr).toContain("unknown command 'certificate'");
  });

  it.each(['protocol', 'resolver', 'relayer'])(
    'injects the %s bootstrap tree after preserving action and approval arguments',
    group => {
      const result = run(group, 'bootstrap', 'destroy', '--yes', '--env', 'dev');
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(`bootstrap.sh|dev|destroy --yes --tree ${group}`);
    },
  );

  it('injects world while preserving pre/post selectors', () => {
    expect(run('world', 'bootstrap', '--only', 'pre', '--env', 'staging').stdout.trim()).toBe(
      'bootstrap.sh|staging|--only pre --tree world',
    );
    expect(run('world', 'bootstrap', 'destroy', '--env', 'staging', '--only', 'post').stdout.trim()).toBe(
      'bootstrap.sh|staging|destroy --only post --tree world',
    );
  });

  it.each(['world', 'protocol', 'resolver', 'relayer'])('routes %s secrets without forwarding approval', group => {
    const result = run(group, 'secrets', '--env', 'staging');
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(`secrets.sh|staging|--tree ${group}`);
    expect(result.stdout).not.toContain('--yes');
  });

  it('extracts --env wherever it appears in child arguments and rejects invalid env input', () => {
    expect(run('protocol', 'bootstrap', '--yes', '--env', 'prod', 'destroy').stdout.trim()).toBe(
      'bootstrap.sh|prod|--yes destroy --tree protocol',
    );
    expect(run('resolver', 'bootstrap').stderr).toContain('--env is required');
    expect(run('resolver', 'bootstrap', '--env', 'qa').stderr).toContain("env 'qa' not supported");
    expect(run('resolver', 'bootstrap', '--env', 'dev', '--env', 'staging').stderr).toContain(
      '--env may be specified only once',
    );
  });

  it('rejects dispatcher-owned selectors and removed state syntax', () => {
    expect(run('protocol', 'bootstrap', '--env', 'dev', '--tree', 'resolver').stderr).toContain(
      '--tree is dispatcher-owned',
    );
    expect(run('protocol', 'bootstrap', '--env', 'dev', '--state-only').stderr).toContain(
      'oxide state provision --env dev',
    );
    expect(run('bootstrap', '--state-only', '--env', 'staging').stderr).toContain(
      'oxide state provision --env staging',
    );
  });

  it('shows group and verb help without an environment or a build', () => {
    for (const args of [
      ['protocol', '--help'],
      ['resolver', 'bootstrap', '--help'],
      ['world', 'secrets', '--help'],
      ['state', '--help'],
      ['builder', '--help'],
      ['prerequisites', '--help'],
    ]) {
      const result = run(...args);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('oxide ');
      expect(result.stderr).not.toContain('BUILD');
    }
  });

  it('keeps protocol contracts on Bash and leaves typed verbs on the compiled route', () => {
    expect(run('protocol', 'contracts', '--env', 'dev').stdout.trim()).toBe('protocol-contracts.sh|dev|');
    const typed = run('resolver', 'apply', '--env', 'dev');
    expect(typed.status).not.toBe(0);
    expect(typed.stderr).toContain('BUILD');
  });

  it('rejects legacy root routes with exact canonical replacements', () => {
    expect(run('bootstrap', 'destroy', '--env', 'dev', '--tree', 'resolver').stderr).toContain(
      "use 'oxide resolver bootstrap destroy --env dev'",
    );
    expect(run('secrets', '--env', 'prod', '--tree', 'world').stderr).toContain("use 'oxide world secrets --env prod'");
  });

  it('rejects unsupported state and world verbs with group-specific errors', () => {
    expect(run('state', 'destroy', '--env', 'dev').stderr).toContain("unknown state verb 'destroy'");
    expect(run('world', 'deploy', '--env', 'dev').stderr).toContain("unknown world verb 'deploy'");
  });
});
