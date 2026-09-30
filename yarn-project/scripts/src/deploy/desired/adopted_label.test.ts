import { afterEach, expect, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { deployment, field } from '../../lib/deployment_env_manifest.fixtures.js';
import { adoptedEntry, adoptedPortalToken, checkedFile } from './adopted_label.js';
import { AdoptedLabelSchema } from './spec.js';

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true })));

function fixture() {
  const directory = mkdtempSync(path.join(tmpdir(), 'oxide-adoption-'));
  directories.push(directory);
  const entry = deployment('v9', 500);
  const bytes = JSON.stringify(entry);
  writeFileSync(path.join(directory, 'snapshot.json'), bytes);
  const l1 = Object.fromEntries(
    Object.entries(entry)
      .filter(([name, value]) => /^0x[0-9a-f]{40}$/.test(String(value)) && name !== 'relayerAddress')
      .map(([name, address]) => [name, { address, codeHash: field(42), checks: {} }]),
  );
  const l2 = Object.fromEntries(
    [
      ['token', 'l2Token'],
      ['broadcaster', 'l2Broadcaster'],
    ].map(([name, key]) => [
      name,
      {
        address: entry[key as keyof typeof entry],
        classId: field(1),
        instanceSha256: 'a'.repeat(64),
        artifact: { file: 'artifact.json', sha256: 'b'.repeat(64) },
      },
    ]),
  );
  const config = AdoptedLabelSchema.parse({
    mode: 'adopted',
    snapshot: 'snapshot.json',
    snapshotSha256: createHash('sha256').update(bytes).digest('hex'),
    aztecNodeUrl: 'https://node.example',
    rollup: '0x' + '11'.repeat(20),
    l1,
    l2,
  });
  return { directory, entry, config };
}

test('adoption retains historical addresses without predicting replacements', () => {
  const { directory, entry, config } = fixture();
  expect(adoptedEntry(directory, 'v9', config)).toEqual(entry);
});

test('adoption rejects missing or substituted contract identities', () => {
  const { directory, config } = fixture();
  delete config.l1.portal;
  expect(() => adoptedEntry(directory, 'v9', config)).toThrow('portal');
  config.l1.portal = { address: '0x' + '22'.repeat(20), codeHash: field(42), checks: {} };
  expect(() => adoptedEntry(directory, 'v9', config)).toThrow('portal');
});

test('adoption cannot substitute an L2 instance', () => {
  const { directory, config } = fixture();
  config.l2.token.address = field(999);
  expect(() => adoptedEntry(directory, 'v9', config)).toThrow('token address');
});

test('adoption reads the Broadcaster of an entry recorded before its rename', () => {
  const { directory, entry, config } = fixture();
  const { l2Broadcaster, ...rest } = entry;
  const recorded = { ...rest, l2SipaBroadcaster: l2Broadcaster };
  const bytes = JSON.stringify(recorded);
  writeFileSync(path.join(directory, 'snapshot.json'), bytes);
  config.snapshotSha256 = createHash('sha256').update(bytes).digest('hex');
  expect(adoptedEntry(directory, 'v9', config)).toEqual(recorded);
  config.l2.broadcaster.address = field(999);
  expect(() => adoptedEntry(directory, 'v9', config)).toThrow('broadcaster address');
});

test('snapshot bytes must match the reviewed checksum', () => {
  const { directory, config } = fixture();
  writeFileSync(path.join(directory, 'snapshot.json'), '{}');
  expect(() => adoptedEntry(directory, 'v9', config)).toThrow('changed');
  writeFileSync(path.join(directory, 'artifact.json'), '{}');
  expect(() => checkedFile(directory, 'artifact.json', 'b'.repeat(64))).toThrow('changed');
});

test('an adopted portal holds the environment token unless its checks name another underlying', () => {
  const { entry, config } = fixture();
  expect(adoptedPortalToken(entry, config)).toBe(entry.token);
  const underlying = '0x' + '33'.repeat(20);
  config.l1.portal.checks = { UNDERLYING: underlying };
  expect(adoptedPortalToken(entry, config)).toBe(underlying);
});
