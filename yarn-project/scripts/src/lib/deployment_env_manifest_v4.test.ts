import { manifestV4UrlFrom } from '@oxide/deploy-lib/deployment_env_state.js';
import { PRE_REGISTRY_SPLIT_PROTOCOL } from '@oxide/oxide-lib/manifest_protocols.js';

import { describe, expect, it } from '@jest/globals';

import type { DeploymentEntry, DeploymentEnvManifest, SharedConfig } from './deployment_env_manifest.js';
import {
  FIXTURE_NOW,
  FIXTURE_PROTOCOLS,
  addr,
  deployment,
  field,
  shared,
  v3Entry,
} from './deployment_env_manifest_v4.fixtures.js';
import {
  type Deployment,
  type DeploymentEnvManifestV4,
  backfillDeployments,
  diffManifests,
  emptyManifestV4,
  envHandlesFromShared,
  loadValidatorV4,
  patchEndpoints,
  removeDeployment,
  upgradeEntry,
  upsertDeployment,
  v4KeyFor,
  validateDeployment,
  validateManifestV4,
} from './deployment_env_manifest_v4.js';

const NOW = FIXTURE_NOW;
const LATER = '2026-09-04T00:00:00.000Z';
const PROTOCOLS = FIXTURE_PROTOCOLS;

function manifest(...entries: Deployment[]): DeploymentEnvManifestV4 {
  return { schemaVersion: '4', deployments: entries };
}

function v3Manifest(versions: DeploymentEnvManifest['versions']): DeploymentEnvManifest {
  return { schemaVersion: '3', shared: shared(), versions };
}

describe('v4 schema', () => {
  const validate = loadValidatorV4();

  it('accepts a full entry and rejects a missing chain handle', () => {
    expect(validate(manifest(deployment('v1', 0x1000)))).toBe(true);
    const { nameRegistry: _dropped, ...noRegistry } = deployment('v1', 0x1000);
    expect(validate(manifest(noRegistry as Deployment))).toBe(false);
  });

  it('requires both protocols and a known entry schemaVersion', () => {
    expect(
      validate(manifest(deployment('v1', 0x1000, { protocols: { relayer: '1.0.0' } as Deployment['protocols'] }))),
    ).toBe(false);
    expect(validate(manifest(deployment('v1', 0x1000, { schemaVersion: '2' as Deployment['schemaVersion'] })))).toBe(
      false,
    );
  });

  it('keeps optional handles optional and tolerates extra keys', () => {
    const extra = {
      ...deployment('v1', 0x1000),
      swapEscrowFactory: addr(0x30),
      registrationController: addr(0x31),
      later: 'x',
    } as Deployment;
    expect(validate(manifest(extra))).toBe(true);
    const { namePortal: _omitted, ...beforeNamePortal } = deployment('v1', 0x1000);
    expect(validate(manifest(beforeNamePortal as Deployment))).toBe(true);
  });
});

describe('validateDeployment / validateManifestV4 / upgradeEntry', () => {
  it('validates an entry against the schema its schemaVersion names', () => {
    expect(() => validateDeployment(deployment('v1', 0x1000))).not.toThrow();
    expect(() => validateDeployment({ ...deployment('v1', 0x1000), schemaVersion: '2' })).toThrow(
      /no schema for entry schemaVersion "2"/,
    );
    expect(() => validateDeployment({ ...deployment('v1', 0x1000), pool: 'nope' })).toThrow(/pool/);
  });

  it('rejects two entries with one portal (any case) or one label', () => {
    const a = deployment('v1', 0x1000);
    expect(() => validateManifestV4(manifest(a, { ...a, portal: a.portal.toUpperCase().replace('0X', '0x') }))).toThrow(
      /portal .* twice/,
    );
    expect(() => validateManifestV4(manifest(a, deployment('v1', 0x2000)))).toThrow(/label v1 names two portals/);
    expect(() => validateManifestV4(manifest(a, deployment('v2', 0x2000)))).not.toThrow();
  });

  it('upgrades schema 1 as identity and refuses unknown schemas', () => {
    const a = deployment('v1', 0x1000);
    expect(upgradeEntry(a)).toEqual(a);
    expect(() => upgradeEntry({ ...a, schemaVersion: '2' } as unknown as Deployment)).toThrow(
      /no schema for entry schemaVersion "2"/,
    );
  });
});

describe('upsertDeployment', () => {
  const v1 = deployment('v1', 0x1000);
  const v2 = deployment('v2', 0x2000, { deployedAt: LATER, updatedAt: LATER });

  it('appends a new portal with deployedAt = updatedAt = now and leaves the other entry byte-identical', () => {
    const before = manifest(v1);
    const after = upsertDeployment(before, deployment('v2', 0x2000, { deployedAt: 'x', updatedAt: 'y' }), LATER);
    expect(after.deployments.map(d => d.portal)).toEqual([v1.portal, v2.portal]);
    expect(after.deployments[1]).toEqual(v2);
    expect(JSON.stringify(after.deployments[0])).toBe(JSON.stringify(v1));
    expect(before.deployments).toHaveLength(1);
  });

  it('replaces a known portal (any case), keeps deployedAt, bumps updatedAt, allows the mutable fields', () => {
    const republish = deployment('v1', 0x1000, {
      portal: v1.portal.toUpperCase().replace('0X', '0x'),
      gitSha: 'f'.repeat(40),
      enclaveUrl: 'https://v1b.example/rpc',
      pcr0: '9'.repeat(96),
      swapEscrowFactory: addr(0x30),
      relayerAddress: addr(0x31),
      resolverGatewayUrl: 'https://gateway2.example/{sender}/{data}',
      deployedAt: 'ignored',
      updatedAt: 'ignored',
    });
    const after = upsertDeployment(manifest(v1, v2), republish, LATER);
    expect(after.deployments).toHaveLength(2);
    expect(after.deployments[0]).toEqual({ ...republish, deployedAt: v1.deployedAt, updatedAt: LATER });
    expect(after.deployments[1]).toEqual(v2);
  });

  it('refuses a change to any frozen field of a known portal', () => {
    for (const [key, value] of [
      ['pool', addr(0x77)],
      ['l2Token', field(0x77)],
      ['l2SipaBroadcaster', field(0x77)],
      ['rollupVersion', '9'],
      ['chainId', '1'],
      ['depositSubsidyManager', addr(0x77)],
      ['operationExecutor', addr(0x77)],
      ['fpcBeneficiary', field(0x77)],
      ['fpcBeneficiarySalt', field(0x77)],
      ['frozenNotesRefundVerifier', addr(0x77)],
      ['frozenNotesRefundVkSha256', 'f'.repeat(64)],
      ['label', 'v1b'],
      ['nameRegistry', addr(0x77)],
      ['sipaFactory', addr(0x77)],
      ['token', addr(0x77)],
      ['ensDomain', 'other.eth'],
    ] as const) {
      expect(() => upsertDeployment(manifest(v1), deployment('v1', 0x1000, { [key]: value }), LATER)).toThrow(
        new RegExp(`${key} changed for portal ${v1.portal}; deploy under a new label`),
      );
    }
  });

  it('lets a frozen optional handle appear on a republish and freezes it after', () => {
    const withController = deployment('v1', 0x1000, { registrationController: addr(0x31) });
    const after = upsertDeployment(manifest(v1), withController, LATER);
    expect(after.deployments[0].registrationController).toBe(addr(0x31));
    expect(() =>
      upsertDeployment(after, deployment('v1', 0x1000, { registrationController: addr(0x32) }), LATER),
    ).toThrow(/registrationController changed for portal/);
  });

  it('lets namePortal appear on a republish of an entry backfilled before the NamePortal and freezes it after', () => {
    const { namePortal: _omitted, ...beforeNamePortal } = v1;
    const stored = manifest(beforeNamePortal as Deployment);
    const after = upsertDeployment(stored, deployment('v1', 0x1000, { namePortal: addr(0x10f) }), LATER);
    expect(after.deployments[0].namePortal).toBe(addr(0x10f));
    expect(() => upsertDeployment(after, deployment('v1', 0x1000, { namePortal: addr(0x110) }), LATER)).toThrow(
      /namePortal changed for portal/,
    );
  });

  it('refuses dropping a frozen field the stored entry has, and lets a sentinel take a real value', () => {
    const { operationExecutor: _dropped, ...withoutExecutor } = deployment('v1', 0x1000);
    expect(() => upsertDeployment(manifest(v1), withoutExecutor as Deployment, LATER)).toThrow(
      /operationExecutor changed for portal/,
    );
    const unwired = deployment('v1', 0x1000, { ensDomain: '', ensNode: '', zkTranscriptLib: addr(0) });
    const wired = deployment('v1', 0x1000, {
      ensDomain: 'oxide.eth',
      ensNode: field(0x10e),
      zkTranscriptLib: addr(0x10a),
    });
    expect(upsertDeployment(manifest(unwired), wired, LATER).deployments[0]).toMatchObject({
      ensDomain: 'oxide.eth',
      zkTranscriptLib: addr(0x10a),
    });
  });

  it('accepts a frozen address that differs only in case', () => {
    const same = deployment('v1', 0x1000, { pool: v1.pool.toUpperCase().replace('0X', '0x') });
    expect(() => upsertDeployment(manifest(v1), same, LATER)).not.toThrow();
  });

  it('refuses a new portal under a label another portal already uses', () => {
    expect(() => upsertDeployment(manifest(v1), deployment('v1', 0x3000), LATER)).toThrow(
      /label v1 already names portal 0x0+1000; a new portal needs a new label/,
    );
  });
});

describe('removeDeployment / patchEndpoints', () => {
  const v1 = deployment('v1', 0x1000);
  const v2 = deployment('v2', 0x2000);

  it('removes by portal (any case) and refuses an unknown portal', () => {
    const after = removeDeployment(manifest(v1, v2), v2.portal.toUpperCase().replace('0X', '0x'));
    expect(after.deployments).toEqual([v1]);
    expect(() => removeDeployment(manifest(v1), v2.portal)).toThrow(/no entry for portal/);
  });

  it('refuses to patch an entry whose schema it cannot upgrade', () => {
    const unknown = { ...v1, schemaVersion: '2' } as unknown as Deployment;
    expect(() => patchEndpoints(manifest(unknown), { resolverGatewayUrl: 'x', accountServiceUrl: 'y' }, LATER)).toThrow(
      /no schema for entry schemaVersion "2"/,
    );
  });

  it('rewrites both endpoints on every entry and bumps every updatedAt', () => {
    const urls = { resolverGatewayUrl: 'https://g2/{sender}/{data}', accountServiceUrl: 'https://a2' };
    const after = patchEndpoints(manifest(v1, v2), urls, LATER);
    for (const d of after.deployments) {
      expect(d.resolverGatewayUrl).toBe(urls.resolverGatewayUrl);
      expect(d.accountServiceUrl).toBe(urls.accountServiceUrl);
      expect(d.updatedAt).toBe(LATER);
      expect(d.deployedAt).toBe(NOW);
    }
  });
});

describe('backfillDeployments', () => {
  const T1 = '2026-09-01T00:00:00.000Z';
  const T2 = '2026-09-02T00:00:00.000Z';
  const opts = { now: LATER };

  it('copies only the named labels, dedups by portal with the earliest timestamp as deployedAt, and bakes shared', () => {
    const v3 = v3Manifest({
      v1: { current: v3Entry('v1', 0x1000, T2), history: [v3Entry('v1', 0x1000, T1)] },
      v5: { current: v3Entry('v5', 0x5000, T1), history: [] },
    });
    const after = backfillDeployments(emptyManifestV4(), v3, ['v1'], opts);
    expect(after.deployments).toHaveLength(1);
    const [d] = after.deployments;
    expect(d).toMatchObject({
      schemaVersion: '1',
      label: 'v1',
      portal: addr(0x1000),
      deployedAt: T1,
      updatedAt: LATER,
      gitSha: 'a'.repeat(40),
      protocols: PROTOCOLS,
      ...shared(),
    });
    expect('version' in d).toBe(false);
    expect('timestamp' in d).toBe(false);
    expect(() => validateManifestV4(after)).not.toThrow();
  });

  it('appends missing portals only, so a re-run changes nothing', () => {
    const v3 = v3Manifest({
      v1: { current: v3Entry('v1', 0x1000, T1), history: [] },
      v2: { current: v3Entry('v2', 0x2000, T2), history: [v3Entry('v1', 0x1000, T1)] },
    });
    const once = backfillDeployments(emptyManifestV4(), v3, ['v1', 'v2'], opts);
    expect(once.deployments.map(d => [d.label, d.portal])).toEqual([
      ['v1', addr(0x1000)],
      ['v2', addr(0x2000)],
    ]);
    const twice = backfillDeployments(once, v3, ['v1', 'v2'], { ...opts, now: 'never' });
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
  });

  it('refuses an unknown label and a label whose history holds two portals', () => {
    const v3 = v3Manifest({
      v5: { current: v3Entry('v5', 0x5000, T2), history: [v3Entry('v5', 0x5001, T1)] },
    });
    expect(() => backfillDeployments(emptyManifestV4(), v3, ['v9'], opts)).toThrow(/versions\.v9 does not exist/);
    expect(() => backfillDeployments(emptyManifestV4(), v3, ['v5'], opts)).toThrow(/label v5 names two portals/);
  });

  it('refuses a v3 entry that lacks a required v4 field, naming it', () => {
    const { fpcFunder: _dropped, ...noFunder } = v3Entry('v1', 0x1000, T1);
    const v3 = v3Manifest({ v1: { current: noFunder as DeploymentEntry, history: [] } });
    expect(() => backfillDeployments(emptyManifestV4(), v3, ['v1'], opts)).toThrow(/fpcFunder/);
  });
});

describe('envHandlesFromShared', () => {
  it('leaves namePortal out when the published block predates the NamePortal', () => {
    const { namePortal: _omitted, ...beforeNamePortal } = shared();
    const { handles } = envHandlesFromShared(beforeNamePortal);
    expect('namePortal' in handles).toBe(false);
  });

  it('passes a split-registry block through with the current protocols', () => {
    expect(envHandlesFromShared(shared())).toEqual({ handles: shared(), protocols: PROTOCOLS });
  });

  it('maps a pre-split accountRegistry to both registry fields with the pre-split protocol', () => {
    const { nameRegistry, accountMetadataRegistry: _dropped, ...legacy } = shared();
    const { handles, protocols } = envHandlesFromShared({ ...legacy, accountRegistry: addr(0x999) });
    expect(handles).toEqual({ ...shared(), nameRegistry: addr(0x999), accountMetadataRegistry: addr(0x999) });
    expect(protocols).toEqual({ relayer: PRE_REGISTRY_SPLIT_PROTOCOL, resolver: PRE_REGISTRY_SPLIT_PROTOCOL });
    expect(nameRegistry).not.toBe(addr(0x999));
  });

  it('refuses a block with no registry, a zero registry, or only one split field', () => {
    const { nameRegistry: _a, accountMetadataRegistry: _b, ...none } = shared();
    expect(() => envHandlesFromShared(none)).toThrow(/neither nameRegistry/);
    expect(() => envHandlesFromShared({ ...none, accountRegistry: addr(0) })).toThrow(/neither nameRegistry/);
    expect(() => envHandlesFromShared({ ...shared(), accountMetadataRegistry: addr(0) })).toThrow(
      /one of nameRegistry/,
    );
  });

  it('backfills a pre-split document with the mapped registries and the pre-split protocol', () => {
    const { nameRegistry: _a, accountMetadataRegistry: _b, ...legacy } = shared();
    const v3: DeploymentEnvManifest = {
      schemaVersion: '3',
      shared: { ...legacy, accountRegistry: addr(0x999) } as unknown as SharedConfig,
      versions: { v1: { current: v3Entry('v1', 0x1000, NOW), history: [] } },
    };
    const [d] = backfillDeployments(emptyManifestV4(), v3, ['v1'], { now: LATER }).deployments;
    expect(d.nameRegistry).toBe(addr(0x999));
    expect(d.accountMetadataRegistry).toBe(addr(0x999));
    expect(d.protocols).toEqual({ relayer: PRE_REGISTRY_SPLIT_PROTOCOL, resolver: PRE_REGISTRY_SPLIT_PROTOCOL });
    expect('accountRegistry' in d).toBe(false);
  });
});

describe('diffManifests / keys', () => {
  it('names added, replaced and removed portals', () => {
    const v1 = deployment('v1', 0x1000);
    const v2 = deployment('v2', 0x2000);
    const lines = diffManifests(
      manifest(v1, v2),
      manifest({ ...v1, gitSha: 'f'.repeat(40) }, deployment('v3', 0x3000)),
    );
    expect(lines).toEqual([`replaced v1 ${v1.portal} (gitSha)`, `removed v2 ${v2.portal}`, `added v3 ${addr(0x3000)}`]);
    expect(diffManifests(manifest(v1), manifest(v1))).toEqual([]);
  });

  it('derives the v4 key and URL from the v3 ones', () => {
    expect(v4KeyFor('staging.json')).toBe('staging.v4.json');
    expect(() => v4KeyFor('staging')).toThrow(/\.json/);
    expect(manifestV4UrlFrom('https://d1g9k2awa2mp7i.cloudfront.net/staging.json')).toBe(
      'https://d1g9k2awa2mp7i.cloudfront.net/staging.v4.json',
    );
    expect(() => manifestV4UrlFrom('https://host/other.txt')).toThrow(/\.json/);
  });
});
