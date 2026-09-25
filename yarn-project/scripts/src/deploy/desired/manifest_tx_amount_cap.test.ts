import { OxidePortalBytecode } from '@oxide/l1-contracts/artifacts.js';
import { TX_AMOUNT_CAP } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs';
import type { Hex } from 'viem';

import type { Deployment, DeploymentEnvManifest } from '../../lib/deployment_env_manifest.js';
import type { DesiredContext } from './context.js';
import { predictEnvironment } from './environment_contracts.js';
import { type PredictedTuple, type TupleInputs, create2Address, predictTuple } from './l1_tuple.js';
import type { ResolvedLabel } from './resolve.js';
import { Resources } from './resources.js';
import { DesiredEnvironmentSchema } from './spec.js';

jest.unstable_mockModule('node:fs', () => ({
  ...fs,
  readFileSync: (file: fs.PathOrFileDescriptor, options?: unknown) =>
    String(file).endsWith('/target/keys/vk')
      ? Buffer.from('test-verification-key')
      : fs.readFileSync(file, options as Parameters<typeof fs.readFileSync>[1]),
}));
const { addManifestResource, bytecodePushes, provenTxAmountCap } = await import('./manifest.js');
const repo = new URL('../../../../../', import.meta.url);
const historic = JSON.parse(
  fs.readFileSync(new URL('deployments/snapshots/staging-v9.json', repo), 'utf8'),
) as Deployment & { l2SipaBroadcaster: string };
const spec = DesiredEnvironmentSchema.parse(
  JSON.parse(fs.readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
);

const A = (n: number): Hex => `0x${n.toString(16).padStart(40, '0')}`;
const INPUTS: TupleInputs = {
  deploymentEnv: 'staging',
  version: 'v10',
  chainId: '11155111',
  owner: A(0xf39f),
  token: A(0x6b9e),
  certManager: A(0x5a6b),
  nitroValidator: A(0x3edb),
  priceFeed: A(0x694a),
  registry: A(0xa0bf),
  rollup: A(0x1234),
  rollupVersion: BigInt(historic.rollupVersion),
  nameRegistry: A(0x7777),
  sipaFactory: A(0x8888),
  fpcBeneficiary: historic.fpcBeneficiary as Hex,
  fpcFundingCut: 10n ** 17n,
  rate: (50_000n * 10n ** 18n) / 86_400n,
  globalLimit: 50_000n * 10n ** 18n,
  depositConfig: { approximateMinProfit: 10n ** 17n, max: 12n * 10n ** 18n, minFee: 25n * 10n ** 16n },
  pricing: {
    withdrawalSubsidyStartPriceWei: 1n,
    refundSubsidyStartPriceWei: 2n,
    maxSubsidyPerWithdrawal: 3n,
    maxSubsidyPerRefund: 4n,
    subsidyPerProverClaim: 5n,
  },
};
const CAP = '2583000000000000000000';
const predicted = predictTuple(INPUTS);
const fromExisting = predictTuple(INPUTS, { portal: predicted.addresses.portal });

async function publish(tuple: PredictedTuple, before: DeploymentEnvManifest): Promise<DeploymentEnvManifest> {
  const context = {
    spec,
    contracts: predictEnvironment(spec).contracts,
  } as unknown as DesiredContext;
  const label = {
    version: 'v10',
    predicted: tuple,
    l2: {
      token: { instance: { address: historic.l2Token } },
      broadcaster: { instance: { address: historic.l2SipaBroadcaster } },
    },
    inputs: { fpcBeneficiary: historic.fpcBeneficiary },
    config: { rollupVersion: historic.rollupVersion, claimFpc: { salt: historic.fpcBeneficiarySalt } },
  } as unknown as ResolvedLabel;
  const options = {
    artifacts: {
      versions: new Map([['v10', { read: () => Promise.resolve({ enclave: { pcr0: historic.pcr0 } }) }]]),
    },
    clouds: new Map([
      [
        'v10',
        {
          read: () =>
            Promise.resolve({ outputs: Object.fromEntries([['enclave_url', { value: historic.enclaveUrl }]]) }),
        },
      ],
    ]),
    dependencies: [],
    now: '2026-09-25T00:00:00.000Z',
  } as unknown as Parameters<typeof addManifestResource>[3];
  return (await addManifestResource(new Resources(), context, new Map([['v10', label]]), options).intended(before))!;
}

const current = (doc: DeploymentEnvManifest) => doc.deployments.find(d => d.label === 'v10')!;

describe('provenTxAmountCap', () => {
  it('proves the cap of a portal predicted from this build', () => {
    expect(predicted.given).not.toContain('portal');
    expect(provenTxAmountCap(predicted)).toBe(TX_AMOUNT_CAP.toString());
    expect(TX_AMOUNT_CAP.toString()).toBe(CAP);
  });

  it('proves nothing for a portal taken from existing, even at the predicted address', () => {
    expect(fromExisting.given).toContain('portal');
    expect(fromExisting.addresses.portal).toBe(predicted.addresses.portal);
    expect(provenTxAmountCap(fromExisting)).toBeUndefined();
  });

  it('proves nothing when the portal is not the CREATE2 address of the portal creation code', () => {
    const moved = { ...predicted, addresses: { ...predicted.addresses, portal: A(0x1234) } };
    expect(provenTxAmountCap(moved)).toBeUndefined();
    const initcode = predicted.initcodes.operationExecutor;
    const otherCode = {
      ...predicted,
      initcodes: { ...predicted.initcodes, portal: initcode },
      addresses: { ...predicted.addresses, portal: create2Address(predicted.salts.portal, initcode) },
    };
    expect(provenTxAmountCap(otherCode)).toBeUndefined();
  });

  it('proves nothing when the compiled portal bytecode does not contain the constant', () => {
    const stale = { portalBytecode: OxidePortalBytecode, txAmountCap: TX_AMOUNT_CAP + 1n };
    expect(provenTxAmountCap(predicted, stale)).toBeUndefined();
    expect(provenTxAmountCap(predicted, { portalBytecode: OxidePortalBytecode, txAmountCap: TX_AMOUNT_CAP })).toBe(CAP);
  });

  it('requires the compiled portal bytecode to contain the constant', () => {
    expect(bytecodePushes(OxidePortalBytecode, TX_AMOUNT_CAP)).toBe(true);
    expect(bytecodePushes(OxidePortalBytecode, TX_AMOUNT_CAP + 1n)).toBe(false);
    expect(bytecodePushes('0x0061ABCD00', 0xabcdn)).toBe(true);
    expect(bytecodePushes('0x0060ab60cd00', 0xabcdn)).toBe(false);
    expect(bytecodePushes('0x5f', 0n)).toBe(false);
  });
});

describe('manifest publication of txAmountCap', () => {
  const before: DeploymentEnvManifest = { schemaVersion: '4', deployments: [historic] };

  it('publishes the cap for a proven portal and leaves the other entries unchanged', async () => {
    const after = await publish(predicted, before);
    expect(current(after).txAmountCap).toBe(CAP);
    expect(after.deployments.find(d => d.label === 'v9')).toEqual(historic);
    expect(historic).not.toHaveProperty('txAmountCap');
    expect(await publish(predicted, after)).toEqual(after);
  });

  it('omits the cap for a portal taken from existing', async () => {
    const after = await publish(fromExisting, before);
    expect(current(after)).not.toHaveProperty('txAmountCap');
    expect(current(after).portal).toBe(predicted.addresses.portal);
  });

  it('adds the cap to an entry published without it, once', async () => {
    const unproven = await publish(fromExisting, before);
    const proven = await publish(predicted, unproven);
    expect(current(proven)).toEqual({ ...current(unproven), txAmountCap: CAP, updatedAt: current(proven).updatedAt });
    expect(proven.deployments.find(d => d.label === 'v9')).toEqual(historic);
  });

  it('keeps a published cap through a republish that cannot prove it', async () => {
    const proven = await publish(predicted, before);
    const republished = await publish(fromExisting, proven);
    expect(current(republished).txAmountCap).toBe(CAP);
    expect(republished).toEqual(proven);
  });

  it('refuses to change a published cap', async () => {
    const proven = await publish(predicted, before);
    const tampered: DeploymentEnvManifest = {
      ...proven,
      deployments: proven.deployments.map(d => (d.label === 'v10' ? { ...d, txAmountCap: '1' } : d)),
    };
    await expect(publish(predicted, tampered)).rejects.toThrow(/txAmountCap changed for portal/);
  });
});
