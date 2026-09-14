import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { assertCallerAccount, requireAztecToolchain, requireTools } from './guards.js';

describe('assertCallerAccount', () => {
  it('accepts the account the deployment env profile names', () => {
    expect(assertCallerAccount('prod', '432342420910')).toBe('432342420910');
  });

  it('refuses another account and names both', () => {
    expect(() => assertCallerAccount('prod', '478111025638')).toThrow(
      /credentials are for 478111025638, but deployment env 'prod' is account 432342420910/,
    );
  });

  it('refuses a missing account id', () => {
    expect(() => assertCallerAccount('dev', undefined)).toThrow(/no account id/);
  });
});

describe('requireTools', () => {
  it('probes plain names on PATH', () => {
    expect(() => requireTools(['oxide-no-such-tool'])).toThrow(
      /missing required tool\(s\) on PATH: oxide-no-such-tool/,
    );
  });

  it('routes aztec-* names through the toolchain helper', () => {
    expect(() => requireTools(['aztec-no-such-tool'])).toThrow(/aztec toolchain check failed for aztec-no-such-tool/);
  });
});

describe('requireAztecToolchain', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'oxide-guards-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A stand-in for aztec-toolchain.sh whose `require_aztec_toolchain` runs `body`. */
  function fakeHelper(body: string): string {
    const file = path.join(dir, 'aztec-toolchain.sh');
    writeFileSync(file, `require_aztec_toolchain() {\n${body}\n}\n`);
    return file;
  }

  it('passes the named tools to the shell helper and returns when it accepts them', () => {
    const seen = path.join(dir, 'seen');
    const helper = fakeHelper(`printf '%s\\n' "$@" > "${seen}"`);
    requireAztecToolchain(['aztec-forge', 'aztec-cast'], helper);
    expect(readFileSync(seen, 'utf8')).toBe('aztec-forge\naztec-cast\n');
  });

  it('throws when the helper rejects the toolchain', () => {
    const helper = fakeHelper('return 1');
    expect(() => requireAztecToolchain(['aztec-forge'], helper)).toThrow(
      /aztec toolchain check failed for aztec-forge/,
    );
  });
});
