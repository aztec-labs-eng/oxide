import { findPackageRoot } from '@aztec-foundation/bb.js/platform';

import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { selectProofs } from './proofs.js';

const version = JSON.parse(readFileSync(path.join(findPackageRoot()!, 'package.json'), 'utf8')).version;
const temporary: string[] = [];

function prover(release: string, avm: boolean) {
  const directory = mkdtempSync(path.join(tmpdir(), 'oxide-prover-test-'));
  temporary.push(directory);
  const binary = path.join(directory, 'aztec-bb-avm');
  writeFileSync(
    binary,
    `#!/bin/sh
case "$1" in
  --version) printf '%s\\n' '${release}' ;;
  --help) printf '%s\\n' 'Aztec Virtual Machine (AVM): ${avm ? 'enabled' : 'disabled'}' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  return binary;
}

afterEach(() => {
  temporary.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true }));
});

describe('local proof opt-in', () => {
  it('ignores environment proof settings and unused binaries without explicit opt-in', () => {
    expect(selectProofs(false, { OXIDE_LOCAL_PROOFS: 'real', OXIDE_LOCAL_BB_BINARY: '/missing/prover' })).toEqual({
      proofs: 'mock',
      bbBinaryPath: undefined,
    });
  });

  it('selects a matching AVM-capable binary when proofs are enabled', () => {
    const binary = prover(version, true);
    expect(selectProofs(true, { OXIDE_LOCAL_BB_BINARY: binary })).toEqual({
      proofs: 'real',
      bbBinaryPath: binary,
    });
  });

  it('rejects an AVM prover from another release', () => {
    expect(() => selectProofs(true, { OXIDE_LOCAL_BB_BINARY: prover('0.0.0', true) })).toThrow(/version/);
  });

  it('rejects a matching standard binary without AVM proving', () => {
    expect(() => selectProofs(true, { OXIDE_LOCAL_BB_BINARY: prover(version, false) })).toThrow(/AVM.*enabled/);
  });

  it('does not fall back to mocks when the configured real prover is missing', () => {
    expect(() => selectProofs(true, { OXIDE_LOCAL_BB_BINARY: '/missing/prover' })).toThrow(/AVM prover/);
  });
});
