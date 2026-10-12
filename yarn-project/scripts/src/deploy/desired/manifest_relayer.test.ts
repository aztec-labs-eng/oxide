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

type Relayer = { signer?: { address: string }; disableSubmission?: boolean } | undefined;
type Second = { token: string; portal: string; depositSubsidy: string; l2Token: string };

/** The v10 entries the deploy publishes for a label with one token, or with `second` as another token. */
const publishEntries = async (relayer: Relayer, second?: Second) => {
  const context = {
    spec,
    contracts: predictEnvironment(spec).contracts,
    signer: () => Promise.resolve({ identity: {}, account: { address: historic.relayerAddress } }),
    secret: () => Promise.resolve({ identity: {}, value: () => `0x${'00'.repeat(31)}01` }),
  } as unknown as DesiredContext;
  const base = {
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
  };
  const other = second && {
    name: 'oth',
    primary: false,
    inputs: { ...base.inputs, token: second.token },
    predicted: {
      addresses: { ...base.predicted.addresses, portal: second.portal, depositSubsidy: second.depositSubsidy },
    },
    l2: { ...base.l2, token: { instance: { address: second.l2Token } } },
  };
  const label = {
    ...base,
    tokens: [
      { name: 'dai', primary: true, inputs: base.inputs, predicted: base.predicted, l2: base.l2 },
      ...(other ? [other] : []),
    ],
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
  return (await manifest.intended(before))!.deployments.filter(entry => entry.label === 'v10');
};

const publish = async (relayer: Relayer) => (await publishEntries(relayer))[0];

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

test('a label with a portal per token publishes an entry per token, each with its own token', async () => {
  const second = {
    token: '0x0000000000000000000000000000000000001250',
    portal: '0x0000000000000000000000000000000000001251',
    depositSubsidy: '0x0000000000000000000000000000000000001252',
    l2Token: `0x${'42'.repeat(32)}`,
  };
  const [dai, oth] = await publishEntries(undefined, second);
  expect([dai.token, oth.token]).toEqual([historic.token, second.token]);
  expect([dai.portal, oth.portal]).toEqual(['0x0000000000000000000000000000000000001234', second.portal]);
  expect([dai.depositSubsidy, oth.depositSubsidy]).toEqual([
    '0x0000000000000000000000000000000000001238',
    second.depositSubsidy,
  ]);
  expect(oth.l2Token).toBe(second.l2Token);
  const shared = [
    'label',
    'rollupVersion',
    'enclaveUrl',
    'pcr0',
    'l2Broadcaster',
    'fpcFunder',
    'fpcBeneficiary',
    'operationExecutor',
  ] as const;
  expect(shared.map(key => oth[key])).toEqual(shared.map(key => dai[key]));
});
