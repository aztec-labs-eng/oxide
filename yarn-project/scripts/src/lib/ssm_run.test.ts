import { describe, expect, it } from '@jest/globals';

import { buildWrapper, readSentinel } from './ssm_run.js';

/** The base64 payload the wrapper decodes for a given file, so a test can assert on real contents. */
function decodedFiles(wrapper: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of wrapper.split('\n')) {
    const match = /^printf '%s' '([A-Za-z0-9+/=]*)' \| base64 -d > "\$WORK\/(.+)"$/.exec(line);
    if (match) {
      out[match[2]!] = Buffer.from(match[1]!, 'base64').toString('utf8');
    }
  }
  return out;
}

describe('buildWrapper', () => {
  const script = {
    files: { 'host_stage.sh': '#!/bin/bash\necho hi\n', 'systemd/a.service': '[Unit]\n' },
    entrypoint: 'host_stage.sh',
  };

  it('ships every file byte-for-byte', () => {
    expect(decodedFiles(buildWrapper(script))).toEqual(script.files);
  });

  it('creates the subdirectories its files need, and only those', () => {
    const wrapper = buildWrapper(script);
    expect(wrapper).toContain('mkdir -p "$WORK/systemd"');
    expect(wrapper.match(/^mkdir -p /gm)).toHaveLength(1);
  });

  it('cleans up the work dir however the script exits', () => {
    expect(buildWrapper(script)).toContain(`trap 'rm -rf "$WORK"' EXIT`);
  });

  it('runs the entrypoint with its env, and makes it executable first', () => {
    const wrapper = buildWrapper({ ...script, env: { IMAGE_URI: 'repo:tag' } });
    expect(wrapper).toContain('chmod +x "$WORK/host_stage.sh"');
    expect(wrapper).toContain(`IMAGE_URI='repo:tag' bash "$WORK/host_stage.sh"`);
  });

  // The host needs an absolute path, which only exists once mktemp has run, so it is assembled there.
  it('resolves work-dir paths on the host rather than here', () => {
    const wrapper = buildWrapper({ ...script, workDirPaths: { UNITS_DIR: 'systemd' } });
    expect(wrapper).toContain(`UNITS_DIR="$WORK/systemd" bash "$WORK/host_stage.sh"`);
  });

  it('rejects an entrypoint that is not in the bundle', () => {
    expect(() => buildWrapper({ ...script, entrypoint: 'missing.sh' })).toThrow(/not one of the bundle's files/);
  });

  it.each([['/etc/passwd'], ['../escape.sh'], ['a/../../b'], ["quo'te.sh"]])('rejects the bundle path %s', bad => {
    expect(() => buildWrapper({ files: { [bad]: 'x' }, entrypoint: bad })).toThrow();
  });

  // A quote would close the wrapper's own quoting and let the value run as shell.
  it('rejects an env value it cannot safely quote', () => {
    expect(() => buildWrapper({ ...script, env: { X: "a'; rm -rf /" } })).toThrow(/single quote/);
  });
});

describe('readSentinel', () => {
  it('returns the payload after the marker', () => {
    expect(readSentinel('noise\n::m::{"a":1}\nmore', '::m::')).toBe('{"a":1}');
  });

  it('throws when the marker never appears', () => {
    expect(() => readSentinel('noise', '::m::')).toThrow(/no ::m:: line/);
  });
});
