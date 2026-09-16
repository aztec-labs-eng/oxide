import { afterEach, expect, test } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { materializeWalletTerraform } from './terraform_source.js';

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'wallet-terraform-source-'));
  temporary.push(directory);
  const checkout = path.join(directory, 'checkout');
  const source = path.join(checkout, 'iac/account-generation');
  mkdirSync(source, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Terraform fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(path.join(checkout, '.gitignore'), '*_override.tf\n');
  writeFileSync(path.join(source, 'main.tf'), 'terraform {}\n');
  writeFileSync(path.join(source, '.terraform.lock.hcl'), 'reviewed provider lock\n');
  writeFileSync(path.join(source, 'init.tftpl'), 'reviewed template\n');
  const commit = () => {
    git('add', '.');
    git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const revision = commit();
  return { checkout, source, revision, commit, destination: path.join(directory, 'snapshot') };
}

test('uses pinned blobs, templates and lockfile despite local edits and ignored or untracked overrides', async () => {
  const f = fixture();
  writeFileSync(path.join(f.source, 'main.tf'), 'unreviewed configuration');
  writeFileSync(path.join(f.source, '.terraform.lock.hcl'), 'unreviewed provider');
  writeFileSync(path.join(f.source, 'init.tftpl'), 'unreviewed template');
  writeFileSync(path.join(f.source, 'local_override.tf'), 'ignored override');
  writeFileSync(path.join(f.source, 'extra.tf'), 'untracked configuration');
  await materializeWalletTerraform(f.checkout, f.revision, f.destination);
  expect(readdirSync(f.destination).sort()).toEqual(['.terraform.lock.hcl', 'init.tftpl', 'main.tf']);
  expect(readFileSync(path.join(f.destination, 'main.tf'), 'utf8')).toBe('terraform {}\n');
  expect(readFileSync(path.join(f.destination, '.terraform.lock.hcl'), 'utf8')).toBe('reviewed provider lock\n');
  expect(readFileSync(path.join(f.destination, 'init.tftpl'), 'utf8')).toBe('reviewed template\n');
});

test('does not use a newer HEAD in place of the pinned revision', async () => {
  const f = fixture();
  writeFileSync(path.join(f.source, 'main.tf'), 'newer configuration');
  f.commit();
  await materializeWalletTerraform(f.checkout, f.revision, f.destination);
  expect(readFileSync(path.join(f.destination, 'main.tf'), 'utf8')).toBe('terraform {}\n');
});

test('refuses a pinned symlink instead of reading outside the source tree', async () => {
  const f = fixture();
  rmSync(path.join(f.source, 'main.tf'));
  symlinkSync('/tmp/outside.tf', path.join(f.source, 'main.tf'));
  await expect(materializeWalletTerraform(f.checkout, f.commit(), f.destination)).rejects.toThrow('regular files');
});

test('requires a committed provider lockfile', async () => {
  const f = fixture();
  rmSync(path.join(f.source, '.terraform.lock.hcl'));
  await expect(materializeWalletTerraform(f.checkout, f.commit(), f.destination)).rejects.toThrow('provider lockfile');
});

test('refuses a movable revision', async () => {
  const f = fixture();
  await expect(materializeWalletTerraform(f.checkout, 'HEAD', f.destination)).rejects.toThrow('full commit hash');
});
