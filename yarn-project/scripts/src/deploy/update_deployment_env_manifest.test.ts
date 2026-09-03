import { describe, expect, it } from '@jest/globals';

import {
  type DeploymentEntry,
  type DeploymentEnvManifest,
  type VersionRecord,
  zeroShared,
} from '../lib/deployment_env_manifest.js';
import { loadValidator } from '../lib/deployment_env_manifest.js';
import { parseMigrateFlags, rollVersionRecord } from './update_deployment_env_manifest.js';

const ROLLUP = '4248422647';
const OTHER_ROLLUP = '9';

function entry(version: string, portal: string, rollupVersion = ROLLUP): DeploymentEntry {
  return { version, portal, rollupVersion, gitSha: `sha-${version}-${portal}` } as unknown as DeploymentEntry;
}

function manifest(versions: Record<string, VersionRecord>): DeploymentEnvManifest {
  return { schemaVersion: '3', shared: {} as DeploymentEnvManifest['shared'], versions };
}

const V1_CURRENT = entry('v1', '0x00000000000000000000000000000000000000A1');
const V1_PRIOR = entry('v1', '0x00000000000000000000000000000000000000a1');
const V5_CURRENT = entry('v5', '0x00000000000000000000000000000000000000B5');
const V5_PRIOR = entry('v5', '0x00000000000000000000000000000000000000B4');
const V3_CURRENT = entry('v3', '0x00000000000000000000000000000000000000C3', OTHER_ROLLUP);

function fixture(): DeploymentEnvManifest {
  return manifest({
    v1: { current: V1_CURRENT, history: [V1_PRIOR] },
    v5: { current: V5_CURRENT, history: [V5_PRIOR] },
    v3: { current: V3_CURRENT, history: [] },
  });
}

const NONE = { migrateFrom: [], noMigrateFrom: false };

describe('rollVersionRecord', () => {
  it('rolls an existing label unchanged: prior current first, prior history verbatim, no dedup', () => {
    const doc = fixture();
    const next = entry('v1', '0x00000000000000000000000000000000000000A2');
    expect(rollVersionRecord(doc, next, NONE)).toEqual({ current: next, history: [V1_CURRENT, V1_PRIOR] });
    expect(doc).toEqual(fixture());
  });

  it("copies a source label's current and history into a new label, deduped by lowercase portal", () => {
    const next = entry('v2', '0x00000000000000000000000000000000000000D2');
    const record = rollVersionRecord(fixture(), next, { migrateFrom: ['v1'], noMigrateFrom: false });
    expect(record).toEqual({ current: next, history: [V1_CURRENT] });
  });

  it('merges two sources in flag order and dedups across them', () => {
    const next = entry('v2', '0x00000000000000000000000000000000000000D2');
    const doc = fixture();
    doc.versions.v5.history = [V5_PRIOR, V1_CURRENT];
    const record = rollVersionRecord(doc, next, { migrateFrom: ['v1', 'v5'], noMigrateFrom: false });
    expect(record.history).toEqual([V1_CURRENT, V5_CURRENT, V5_PRIOR]);
  });

  it('drops a source entry whose portal equals the new current portal', () => {
    const next = entry('v2', V1_CURRENT.portal.toLowerCase());
    const record = rollVersionRecord(fixture(), next, { migrateFrom: ['v1'], noMigrateFrom: false });
    expect(record.history).toEqual([]);
  });

  it('repairs an existing label: prior chain verbatim, then unseen source portals', () => {
    const doc = fixture();
    const v2Current = entry('v2', '0x00000000000000000000000000000000000000D2');
    doc.versions.v2 = { current: v2Current, history: [] };
    const next = entry('v2', '0x00000000000000000000000000000000000000D3');
    const record = rollVersionRecord(doc, next, { migrateFrom: ['v1'], noMigrateFrom: false });
    expect(record.history).toEqual([v2Current, V1_CURRENT]);
  });

  it('refuses a source entry on another rollup version', () => {
    const next = entry('v2', '0x00000000000000000000000000000000000000D2');
    expect(() => rollVersionRecord(fixture(), next, { migrateFrom: ['v3'], noMigrateFrom: false })).toThrow(
      /--migrate-from v3: portal 0x0+C3 runs rollup 9, v2 runs 4248422647/,
    );
  });

  it('refuses a new label beside a same-rollup label without a flag', () => {
    const next = entry('v2', '0x00000000000000000000000000000000000000D2');
    expect(() => rollVersionRecord(fixture(), next, NONE)).toThrow(
      /versions\.v2 is new and v1, v5 already run rollup 4248422647; pass --migrate-from/,
    );
  });

  it('publishes an empty history for a new label with --no-migrate-from', () => {
    const next = entry('v2', '0x00000000000000000000000000000000000000D2');
    expect(rollVersionRecord(fixture(), next, { migrateFrom: [], noMigrateFrom: true })).toEqual({
      current: next,
      history: [],
    });
  });

  it('needs no flag for a new label beside only other-rollup labels', () => {
    const doc = manifest({ v3: { current: V3_CURRENT, history: [] } });
    const next = entry('v2', '0x00000000000000000000000000000000000000D2');
    expect(rollVersionRecord(doc, next, NONE)).toEqual({ current: next, history: [] });
  });

  it('refuses an unknown source, the label itself as source, both flags, and --no-migrate-from on an existing label', () => {
    const next = entry('v2', '0x00000000000000000000000000000000000000D2');
    expect(() => rollVersionRecord(fixture(), next, { migrateFrom: ['v9'], noMigrateFrom: false })).toThrow(
      /--migrate-from v9: versions\.v9 does not exist \(available: v1, v3, v5\)/,
    );
    expect(() => rollVersionRecord(fixture(), next, { migrateFrom: ['v2'], noMigrateFrom: false })).toThrow(
      /--migrate-from v2 names the label under publish/,
    );
    expect(() => rollVersionRecord(fixture(), next, { migrateFrom: ['v1'], noMigrateFrom: true })).toThrow(
      /--migrate-from and --no-migrate-from are mutually exclusive/,
    );
    const v1Next = entry('v1', '0x00000000000000000000000000000000000000A2');
    expect(() => rollVersionRecord(fixture(), v1Next, { migrateFrom: [], noMigrateFrom: true })).toThrow(
      /--no-migrate-from applies to a new label only; versions\.v1 exists/,
    );
  });
});

describe('rollVersionRecord document validity', () => {
  function fullEntry(version: string, portal: string): DeploymentEntry {
    const addr = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;
    const field = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
    return {
      version,
      gitSha: 'a'.repeat(40),
      timestamp: '2026-09-03T00:00:00.000Z',
      portal,
      pool: addr(2),
      depositSubsidyManager: addr(3),
      withdrawalSubsidyManager: addr(4),
      l2Token: field(5),
      l2SipaBroadcaster: field(6),
      frozenNotesRefundVerifier: addr(7),
      frozenDepositRefundVerifier: addr(8),
      unprocessedDepositRefundVerifier: addr(9),
      pcr0: 'b'.repeat(96),
      enclaveUrl: `https://${version}.example.test/rpc`,
      rollupVersion: ROLLUP,
      frozenNotesRefundVkSha256: 'c'.repeat(64),
      frozenDepositRefundVkSha256: 'd'.repeat(64),
      unprocessedDepositRefundVkSha256: 'e'.repeat(64),
    } as DeploymentEntry;
  }

  it('publishes a schema-valid document after a cross-label copy', () => {
    const v1 = fullEntry('v1', '0x00000000000000000000000000000000000000A1');
    const doc: DeploymentEnvManifest = {
      schemaVersion: '3',
      shared: zeroShared(),
      versions: { v1: { current: v1, history: [fullEntry('v1', '0x00000000000000000000000000000000000000A0')] } },
    };
    const next = fullEntry('v2', '0x00000000000000000000000000000000000000D2');
    const rolled: DeploymentEnvManifest = {
      ...doc,
      versions: { ...doc.versions, v2: rollVersionRecord(doc, next, { migrateFrom: ['v1'], noMigrateFrom: false }) },
    };
    const validate = loadValidator();
    expect(validate(rolled)).toBe(true);
    expect(rolled.versions.v2.history.map(h => h.version)).toEqual(['v1', 'v1']);
  });
});

describe('parseMigrateFlags', () => {
  it('reads zero, one, and two --migrate-from occurrences plus --no-migrate-from', () => {
    expect(parseMigrateFlags(['--version', 'v2'])).toEqual({ migrateFrom: [], noMigrateFrom: false });
    expect(parseMigrateFlags(['--migrate-from', 'v1'])).toEqual({ migrateFrom: ['v1'], noMigrateFrom: false });
    expect(parseMigrateFlags(['--migrate-from', 'v1', '--only', '05-manifest', '--migrate-from', 'v5'])).toEqual({
      migrateFrom: ['v1', 'v5'],
      noMigrateFrom: false,
    });
    expect(parseMigrateFlags(['--no-migrate-from'])).toEqual({ migrateFrom: [], noMigrateFrom: true });
  });

  it('throws when --migrate-from has no value', () => {
    expect(() => parseMigrateFlags(['--migrate-from'])).toThrow(/--migrate-from requires a value/);
    expect(() => parseMigrateFlags(['--migrate-from', '--yes'])).toThrow(/--migrate-from requires a value/);
  });
});
