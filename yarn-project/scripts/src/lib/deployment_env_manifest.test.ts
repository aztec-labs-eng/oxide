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
const OTHER_TOKEN = addr(0x7e2);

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
});

describe('validateManifest', () => {
  it('validates each entry against the deployment schema', () => {
    expect(() => validateManifest(manifest(deployment('v1', 0x1000)))).not.toThrow();
    expect(() => validateManifest(manifest({ ...deployment('v1', 0x1000), depositSubsidy: 'nope' }))).toThrow(
      /depositSubsidy/,
    );
  });

  it('rejects two entries with one portal (any case), or one label and one token', () => {
    const a = deployment('v1', 0x1000);
    expect(() => validateManifest(manifest(a, { ...a, portal: a.portal.toUpperCase().replace('0X', '0x') }))).toThrow(
      /portal .* twice/,
    );
    expect(() => validateManifest(manifest(a, deployment('v1', 0x2000)))).toThrow(/label v1 names two portals/);
    const upperToken = a.token.toUpperCase().replace('0X', '0x');
    expect(() => validateManifest(manifest(a, deployment('v1', 0x2000, { token: upperToken })))).toThrow(
      /label v1 names two portals/,
    );
    expect(() => validateManifest(manifest(a, deployment('v2', 0x2000)))).not.toThrow();
  });

  it('rejects one label on two rollup versions', () => {
    const a = deployment('v1', 0x1000);
    const b = deployment('v1', 0x2000, { token: OTHER_TOKEN, rollupVersion: '9' });
    expect(() => validateManifest(manifest(a, b))).toThrow(/label v1 names two rollup versions/);
  });

  it('accepts one label with a portal per token', () => {
    const a = deployment('v1', 0x1000);
    expect(() => validateManifest(manifest(a, deployment('v1', 0x2000, { token: OTHER_TOKEN })))).not.toThrow();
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
      swapEscrowFactoryV2: addr(0x30),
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

  it('allows a republish to move a stored swapEscrowFactoryV2 and keeps every other field', () => {
    const stored = deployment('v1', 0x1000, { swapEscrowFactory: addr(0x2f), swapEscrowFactoryV2: addr(0x30) });
    const republish = deployment('v1', 0x1000, { swapEscrowFactory: addr(0x2f), swapEscrowFactoryV2: addr(0x32) });
    const after = upsertDeployment(manifest(stored, v2), republish, LATER);
    expect(after.deployments[0]).toEqual({ ...stored, swapEscrowFactoryV2: addr(0x32), updatedAt: LATER });
    expect(after.deployments[1]).toEqual(v2);
  });

  it('allows a republish to move stored bridge escrow factories', () => {
    const stored = deployment('v1', 0x1000, {
      cctpBridgeEscrowFactory: addr(0x30),
      acrossBridgeEscrowFactory: addr(0x31),
    });
    const republish = deployment('v1', 0x1000, {
      cctpBridgeEscrowFactory: addr(0x32),
      acrossBridgeEscrowFactory: addr(0x33),
    });
    const after = upsertDeployment(manifest(stored), republish, LATER);
    expect(after.deployments[0]).toEqual({
      ...stored,
      cctpBridgeEscrowFactory: addr(0x32),
      acrossBridgeEscrowFactory: addr(0x33),
      updatedAt: LATER,
    });
  });

  it('refuses a republish that moves a stored swapEscrowFactory, which older wallets read', () => {
    const stored = deployment('v1', 0x1000, { swapEscrowFactory: addr(0x30) });
    const republish = deployment('v1', 0x1000, { swapEscrowFactory: addr(0x32) });
    expect(() => upsertDeployment(manifest(stored), republish, LATER)).toThrow(
      new RegExp(`swapEscrowFactory changed for portal ${stored.portal}; deploy under a new label`),
    );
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

  it('refuses a new portal under a label another portal already uses for the same token', () => {
    expect(() => upsertDeployment(manifest(v1), deployment('v1', 0x3000), LATER)).toThrow(
      /label v1 already names portal 0x0+1000 for token .*; a new portal needs a new label/,
    );
  });

  it('adds a portal for another token under the same label', () => {
    const other = deployment('v1', 0x3000, { token: OTHER_TOKEN });
    expect(upsertDeployment(manifest(v1), other, LATER).deployments.map(d => d.portal)).toEqual([
      v1.portal,
      other.portal,
    ]);
  });
});
