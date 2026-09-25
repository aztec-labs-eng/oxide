import { describe, expect, it } from '@jest/globals';

import { addr, deployment, field } from './deployment_env_manifest.fixtures.js';
import {
  type Deployment,
  type DeploymentEnvManifest,
  loadValidator,
  upsertDeployment,
  validateManifest,
} from './deployment_env_manifest.js';

const LATER = '2026-09-04T00:00:00.000Z';

function manifest(...entries: Deployment[]): DeploymentEnvManifest {
  return { schemaVersion: '4', deployments: entries };
}

describe('schema', () => {
  const validate = loadValidator();

  it('accepts a full entry and rejects a missing chain handle', () => {
    expect(validate(manifest(deployment('v1', 0x1000)))).toBe(true);
    const { nameRegistry: _dropped, ...noRegistry } = deployment('v1', 0x1000);
    expect(validate(manifest(noRegistry as Deployment))).toBe(false);
  });

  it('keeps an entry that predates the withdrawal executor and the subsidy split valid', () => {
    const { plainWithdrawalExecutor: _executor, ...noExecutor } = deployment('v1', 0x1000);
    expect(validate(manifest(noExecutor as Deployment))).toBe(true);
    const { withdrawalSubsidy: _withdrawal, proverSubsidy: _prover, ...noSubsidies } = deployment('v1', 0x1000);
    expect(validate(manifest(noSubsidies as Deployment))).toBe(true);
  });

  it('rejects any envelope but "4" and ignores a schemaVersion on an entry', () => {
    expect(validate({ schemaVersion: '3', deployments: [] })).toBe(false);
    expect(validate(manifest({ ...deployment('v1', 0x1000), schemaVersion: '1' } as unknown as Deployment))).toBe(true);
  });

  it('keeps optional handles optional and tolerates extra keys', () => {
    const extra = {
      ...deployment('v1', 0x1000),
      swapEscrowFactory: addr(0x30),
      registrationController: addr(0x31),
      later: 'x',
    } as Deployment;
    expect(validate(manifest(extra))).toBe(true);
  });

  it('accepts txAmountCap only as a positive decimal string', () => {
    expect(validate(manifest(deployment('v1', 0x1000, { txAmountCap: '2583000000000000000000' })))).toBe(true);
    for (const bad of ['', '0', '02583', '-1', '2583e18', '0x8c06536eadf1fc0000', 2583]) {
      const entry = { ...deployment('v1', 0x1000), txAmountCap: bad } as unknown as Deployment;
      expect(validate(manifest(entry))).toBe(false);
    }
  });
});

describe('validateManifest', () => {
  it('validates each entry against the deployment schema', () => {
    expect(() => validateManifest(manifest(deployment('v1', 0x1000)))).not.toThrow();
    expect(() => validateManifest(manifest({ ...deployment('v1', 0x1000), depositSubsidy: 'nope' }))).toThrow(
      /depositSubsidy/,
    );
  });

  it('rejects two entries with one portal (any case) or one label', () => {
    const a = deployment('v1', 0x1000);
    expect(() => validateManifest(manifest(a, { ...a, portal: a.portal.toUpperCase().replace('0X', '0x') }))).toThrow(
      /portal .* twice/,
    );
    expect(() => validateManifest(manifest(a, deployment('v1', 0x2000)))).toThrow(/label v1 names two portals/);
    expect(() => validateManifest(manifest(a, deployment('v2', 0x2000)))).not.toThrow();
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

  it('allows a republish to move a stored swapEscrowFactory and keeps every other field', () => {
    const stored = deployment('v1', 0x1000, { swapEscrowFactory: addr(0x30) });
    const republish = deployment('v1', 0x1000, { swapEscrowFactory: addr(0x32) });
    const after = upsertDeployment(manifest(stored, v2), republish, LATER);
    expect(after.deployments[0]).toEqual({ ...stored, swapEscrowFactory: addr(0x32), updatedAt: LATER });
    expect(after.deployments[1]).toEqual(v2);
  });

  it('refuses a change to any frozen field of a known portal', () => {
    for (const [key, value] of [
      ['l2Token', field(0x77)],
      ['l2Broadcaster', field(0x77)],
      ['rollupVersion', '9'],
      ['chainId', '1'],
      ['depositSubsidy', addr(0x77)],
      ['operationExecutor', addr(0x77)],
      ['fpcBeneficiary', field(0x77)],
      ['fpcBeneficiarySalt', field(0x77)],
      ['frozenNotesRefundVerifier', addr(0x77)],
      ['frozenNotesRefundVkSha256', 'f'.repeat(64)],
      ['label', 'v1b'],
      ['nameRegistry', addr(0x77)],
      ['namePortal', addr(0x77)],
      ['sipaFactory', addr(0x77)],
      ['token', addr(0x77)],
      ['ensDomain', 'other.eth'],
    ] as const) {
      expect(() => upsertDeployment(manifest(v1), deployment('v1', 0x1000, { [key]: value }), LATER)).toThrow(
        new RegExp(`${key} changed for portal ${v1.portal}; deploy under a new label`),
      );
    }
  });

  it('freezes a field the schema does not name once the stored entry carries it', () => {
    const stored = { ...v1, later: addr(0x40) } as Deployment;
    expect(() => upsertDeployment(manifest(stored), { ...v1, later: addr(0x41) } as Deployment, LATER)).toThrow(
      /later changed for portal/,
    );
    expect(() => upsertDeployment(manifest(stored), stored, LATER)).not.toThrow();
  });

  it('carries a retired field through a republish and never adds one to a new entry', () => {
    for (const retired of [
      'depositFeeStore',
      'pool',
      'depositGateway',
      'l2SipaBroadcaster',
      'depositSubsidyManager',
    ] as const) {
      const stored = { ...v1, [retired]: addr(0x106) } as Deployment;
      const after = upsertDeployment(manifest(stored), deployment('v1', 0x1000), LATER);
      expect(after.deployments[0]).toMatchObject({ [retired]: addr(0x106), updatedAt: LATER });
      expect(upsertDeployment(manifest(), deployment('v2', 0x2000), LATER).deployments[0]).not.toHaveProperty(retired);
    }
  });

  it('lets an entry gain txAmountCap once, keeps it through a republish that omits it and refuses a change', () => {
    const cap = '2583000000000000000000';
    const proven = deployment('v1', 0x1000, { txAmountCap: cap });
    const gained = upsertDeployment(manifest(v1, v2), proven, LATER);
    expect(gained.deployments[0]).toEqual({ ...proven, deployedAt: v1.deployedAt, updatedAt: LATER });
    expect(gained.deployments[1]).toEqual(v2);
    const kept = upsertDeployment(gained, deployment('v1', 0x1000), LATER);
    expect(kept.deployments[0]).toEqual(gained.deployments[0]);
    expect(() => upsertDeployment(gained, deployment('v1', 0x1000, { txAmountCap: '1' }), LATER)).toThrow(
      /txAmountCap changed for portal/,
    );
    expect(upsertDeployment(manifest(v1), deployment('v1', 0x1000), LATER).deployments[0]).not.toHaveProperty(
      'txAmountCap',
    );
  });

  it('lets a frozen optional handle appear on a republish and freezes it after', () => {
    const withController = deployment('v1', 0x1000, { registrationController: addr(0x31) });
    const after = upsertDeployment(manifest(v1), withController, LATER);
    expect(after.deployments[0].registrationController).toBe(addr(0x31));
    expect(() =>
      upsertDeployment(after, deployment('v1', 0x1000, { registrationController: addr(0x32) }), LATER),
    ).toThrow(/registrationController changed for portal/);
  });

  it('refuses dropping a frozen field the stored entry has, and lets a late field take its first real value', () => {
    const { operationExecutor: _dropped, ...withoutExecutor } = deployment('v1', 0x1000);
    expect(() => upsertDeployment(manifest(v1), withoutExecutor as Deployment, LATER)).toThrow(
      /operationExecutor changed for portal/,
    );
    const unwired = deployment('v1', 0x1000, {
      ensDomain: '',
      ensNode: '',
      zkTranscriptLib: addr(0),
      namePortal: addr(0),
    });
    const wired = deployment('v1', 0x1000, {
      ensDomain: 'oxide.eth',
      ensNode: field(0x10e),
      zkTranscriptLib: addr(0x10a),
      namePortal: addr(0x10f),
    });
    const after = upsertDeployment(manifest(unwired), wired, LATER);
    expect(after.deployments[0]).toMatchObject({
      ensDomain: 'oxide.eth',
      zkTranscriptLib: addr(0x10a),
      namePortal: addr(0x10f),
    });
    expect(() => upsertDeployment(after, deployment('v1', 0x1000, { namePortal: addr(0x110) }), LATER)).toThrow(
      /namePortal changed for portal/,
    );
  });

  it('keeps a zero chain handle frozen when it is not a late field', () => {
    for (const key of ['token', 'nameRegistry', 'sipaFactory', 'depositSubsidy'] as const) {
      const zero = deployment('v1', 0x1000, { [key]: addr(0) });
      expect(() => upsertDeployment(manifest(zero), deployment('v1', 0x1000), LATER)).toThrow(
        new RegExp(`${key} changed for portal`),
      );
    }
  });

  it('accepts a frozen address that differs only in case', () => {
    const same = deployment('v1', 0x1000, {
      depositSubsidy: v1.depositSubsidy.toUpperCase().replace('0X', '0x'),
    });
    expect(() => upsertDeployment(manifest(v1), same, LATER)).not.toThrow();
  });

  it('refuses a new portal under a label another portal already uses', () => {
    expect(() => upsertDeployment(manifest(v1), deployment('v1', 0x3000), LATER)).toThrow(
      /label v1 already names portal 0x0+1000; a new portal needs a new label/,
    );
  });
});
