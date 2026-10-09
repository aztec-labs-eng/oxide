import { describe, expect, it } from '@jest/globals';
import { type Address, type PublicClient, getAddress } from 'viem';
import { namehash } from 'viem/ens';

import type { EnsRecord } from '../deploy/desired/ens.js';
import { addr, deployment } from './deployment_env_manifest.fixtures.js';
import type { Deployment, DeploymentEnvManifest } from './deployment_env_manifest.js';
import { byLabel, selectLive } from './live_deployment.js';

const MODULE_A = addr(0xa1);
const MODULE_B = addr(0xb1);
const REGISTRY = addr(0xe0) as Address;
const TOKEN = addr(0x10b);
const OTHER_TOKEN = addr(0x7e2);

function manifest(...entries: Deployment[]): DeploymentEnvManifest {
  return { schemaVersion: '4', deployments: entries };
}

/** A chain whose ENS registry names `resolver`, answering only the read of the given registry version. */
function chain(resolver: string, version: EnsRecord['version']): PublicClient {
  return {
    readContract: ({ address, functionName, args }: { address: string; functionName: string; args: unknown[] }) => {
      expect(address).toBe(REGISTRY);
      if (version === 'v1') {
        expect([functionName, args]).toEqual(['resolver', [namehash('oxide.eth')]]);
      } else {
        expect([functionName, args]).toEqual(['getResolver', ['oxide']]);
      }
      return Promise.resolve(getAddress(resolver));
    },
  } as unknown as PublicClient;
}

const V1: EnsRecord = { domain: 'oxide.eth', registry: REGISTRY, version: 'v1' };
const V2: EnsRecord = { ...V1, version: 'v2' };

const genA1 = deployment('v10', 0x1000, { sipaResolver: MODULE_A, deployedAt: '2026-09-01T00:00:00.000Z' });
const genA2 = deployment('v11', 0x2000, { sipaResolver: MODULE_A, deployedAt: '2026-09-02T00:00:00.000Z' });
const genB = deployment('v12', 0x3000, {
  sipaResolver: MODULE_B,
  nameRegistry: addr(0x201),
  deployedAt: '2026-09-03T00:00:00.000Z',
});

describe('selectLive', () => {
  it('returns the newest entry of the generation the ENS record names', async () => {
    expect((await selectLive(manifest(genA1, genA2), chain(MODULE_A, 'v1'), V1, TOKEN)).label).toBe('v11');
  });

  it('keeps the old generation while a newer published generation waits for its cutover', async () => {
    expect((await selectLive(manifest(genA1, genA2, genB), chain(MODULE_A, 'v2'), V2, TOKEN)).label).toBe('v11');
  });

  it('refuses when the ENS record names a module no entry names', async () => {
    await expect(selectLive(manifest(genA1, genA2), chain(MODULE_B, 'v1'), V1, TOKEN)).rejects.toThrow(
      /no entry for the module ENS names for oxide\.eth .*newest entry: v11.*Wait for the manifest publish/,
    );
  });

  it('refuses when generations that share the resolution module disagree on another contract', async () => {
    const mixed = deployment('v13', 0x4000, {
      sipaResolver: MODULE_A,
      accountFactory: addr(0x204),
      deployedAt: '2026-09-04T00:00:00.000Z',
    });
    await expect(selectLive(manifest(genA2, mixed), chain(MODULE_A, 'v1'), V1, TOKEN)).rejects.toThrow(
      /disagree on accountFactory \(v11, v13\)/,
    );
  });

  it('falls back to entries of another token when the generation has none of the environment token', async () => {
    const other = deployment('v11', 0x5000, { sipaResolver: MODULE_A, token: OTHER_TOKEN });
    expect((await selectLive(manifest(other), chain(MODULE_A, 'v1'), V1, TOKEN)).portal).toBe(other.portal);
  });

  it('refuses when entries of different tokens in one generation disagree on another contract', async () => {
    const other = deployment('v11', 0x5000, {
      sipaResolver: MODULE_A,
      token: OTHER_TOKEN,
      accountFactory: addr(0x204),
    });
    await expect(selectLive(manifest(genA2, other), chain(MODULE_A, 'v1'), V1, TOKEN)).rejects.toThrow(
      /disagree on accountFactory/,
    );
  });

  it('ignores the entries of other tokens', async () => {
    const other = deployment('v11', 0x5000, {
      sipaResolver: MODULE_A,
      token: OTHER_TOKEN,
      deployedAt: '2026-09-05T00:00:00.000Z',
    });
    expect((await selectLive(manifest(genA2, other), chain(MODULE_A, 'v1'), V1, TOKEN)).portal).toBe(genA2.portal);
  });

  it('matches a checksummed record against lowercase entries', async () => {
    const lower = deployment('v10', 0x1000, { sipaResolver: MODULE_A.toLowerCase() });
    expect(
      (await selectLive(manifest(lower), chain(MODULE_A.toUpperCase().replace('0X', '0x'), 'v1'), V1, TOKEN)).label,
    ).toBe('v10');
  });
});

describe('byLabel', () => {
  it('returns the named entry and refuses an unknown label', () => {
    expect(byLabel(manifest(genA1, genB), 'v12', TOKEN)).toBe(genB);
    expect(() => byLabel(manifest(genA1), 'v9', TOKEN)).toThrow(/no entry for label v9/);
  });

  it('returns the entry of the environment token when the label has a portal per token', () => {
    const other = deployment('v12', 0x5000, { token: OTHER_TOKEN });
    expect(byLabel(manifest(other, genB), 'v12', TOKEN)).toBe(genB);
  });

  it('compares the environment token in any case', () => {
    const other = deployment('v12', 0x5000, { token: OTHER_TOKEN });
    expect(byLabel(manifest(other, genB), 'v12', TOKEN.toUpperCase().replace('0X', '0x'))).toBe(genB);
  });

  it("returns a label's only entry whatever its token", () => {
    const adopted = deployment('v12', 0x5000, { token: OTHER_TOKEN });
    expect(byLabel(manifest(genA1, adopted), 'v12', TOKEN)).toBe(adopted);
  });

  it('refuses a label with several entries and none for the environment token', () => {
    const one = deployment('v12', 0x5000, { token: OTHER_TOKEN });
    const two = deployment('v12', 0x6000, { token: addr(0x7e3) });
    expect(() => byLabel(manifest(one, two), 'v12', TOKEN)).toThrow(/several entries and none for token/);
  });
});
