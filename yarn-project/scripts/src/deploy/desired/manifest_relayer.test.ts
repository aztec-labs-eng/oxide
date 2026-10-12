import { expect, jest, test } from '@jest/globals';
import * as fs from 'node:fs';

import type { Deployment, DeploymentEnvManifest } from '../../lib/deployment_env_manifest.js';
import type { DesiredContext } from './context.js';
import { predictEnvironment } from './environment_contracts.js';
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
const { addManifestResource } = await import('./manifest.js');
const repo = new URL('../../../../../', import.meta.url);
const historic = JSON.parse(
  fs.readFileSync(new URL('deployments/snapshots/staging-v9.json', repo), 'utf8'),
) as Deployment & { l2SipaBroadcaster: string };
const spec = DesiredEnvironmentSchema.parse(
  JSON.parse(fs.readFileSync(new URL('./fixtures/staging.json', import.meta.url), 'utf8')),
);

const publish = async (relayer: { signer?: { address: string }; disableSubmission?: boolean } | undefined) => {
  const context = {
    spec,
    contracts: predictEnvironment(spec).contracts,
    signer: () => Promise.resolve({ identity: {}, account: { address: historic.relayerAddress } }),
    secret: () => Promise.resolve({ identity: {}, value: () => `0x${'00'.repeat(31)}01` }),
  } as unknown as DesiredContext;
  const label = {
    version: 'v10',
    predicted: {
      addresses: {
        ...historic,
        portal: '0x0000000000000000000000000000000000001234',
        withdrawalSubsidy: '0x0000000000000000000000000000000000001235',
        proverSubsidy: '0x0000000000000000000000000000000000001236',
        plainWithdrawalExecutor: '0x0000000000000000000000000000000000001237',
        depositSubsidy: '0x0000000000000000000000000000000000001238',
        updateMetadataSIPAImplementation: '0x0000000000000000000000000000000000001239',
        frozenNotes: historic.frozenNotesRefundVerifier,
        frozenDeposit: historic.frozenDepositRefundVerifier,
        unprocessedDeposit: historic.unprocessedDepositRefundVerifier,
      },
    },
    l2: {
      token: { instance: { address: historic.l2Token } },
      broadcaster: { instance: { address: historic.l2SipaBroadcaster } },
    },
    inputs: { fpcBeneficiary: historic.fpcBeneficiary, token: historic.token },
    config: {
      rollupVersion: historic.rollupVersion,
      claimFpc: { salt: historic.fpcBeneficiarySalt },
      ...(relayer ? { relayer } : {}),
    },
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
    now: '2026-09-17T00:00:00.000Z',
  } as unknown as Parameters<typeof addManifestResource>[3];
  const manifest = addManifestResource(new Resources(), context, new Map([['v10', label]]), options);
  const before: DeploymentEnvManifest = { schemaVersion: '4', deployments: [historic] };
  return (await manifest.intended(before))!.deployments.find(entry => entry.label === 'v10')!;
};

test('a label without a relayer publishes no relayer address', async () => {
  const withRelayer = await publish({ signer: { address: historic.relayerAddress! } });
  const withoutRelayer = await publish(undefined);
  expect(withRelayer.relayerAddress).toBe(historic.relayerAddress);
  expect(withoutRelayer).not.toHaveProperty('relayerAddress');
  const { relayerAddress: _relayerAddress, ...rest } = withRelayer;
  expect(withoutRelayer).toEqual(rest);
});

test('a relayer with submission disabled publishes no relayer address', async () => {
  const withSigner = await publish({ signer: { address: historic.relayerAddress! }, disableSubmission: true });
  const withoutSigner = await publish({ disableSubmission: true });
  expect(withSigner).not.toHaveProperty('relayerAddress');
  expect(withoutSigner).not.toHaveProperty('relayerAddress');
});
