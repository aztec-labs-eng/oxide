import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../bash/tee/check_tee_eif.sh', import.meta.url));

test('standalone EIF check reads the combined host release', t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-check-eif-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'sha256sum'), '#!/usr/bin/env bash\nshasum -a 256 "$1"\n', { mode: 0o755 });
  const measurements = { PCR0: 'A'.repeat(96), PCR1: 'B'.repeat(96), PCR2: 'C'.repeat(96) };
  writeFileSync(
    path.join(bin, 'nitro-cli'),
    `#!/usr/bin/env bash\necho '${JSON.stringify({ Measurements: measurements })}'\n`,
    { mode: 0o755 },
  );
  const eif = path.join(directory, 'oxide.eif');
  const bytes = Buffer.from('known EIF bytes');
  writeFileSync(eif, bytes);
  const host = path.join(directory, 'host-release.json');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const release = { eif: { sha256: digest }, measurements };
  writeFileSync(host, JSON.stringify(release));
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` };
  const check = () => spawnSync('bash', [script, host, eif], { env, encoding: 'utf8' });
  assert.equal(check().status, 0);
  writeFileSync(host, JSON.stringify({ ...release, eif: { sha256: '0'.repeat(64) } }));
  assert.match(check().stderr, /SHA256 differs/);
});
