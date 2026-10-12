import { expect, jest, test } from '@jest/globals';
import * as fs from 'node:fs';

import type { Deployment, DeploymentEnvManifest } from '../../lib/deployment_env_manifest.js';
import type { DesiredContext } from './context.js';
import { addCutover } from './cutover.js';
import { predictEnvironment } from './environment_contracts.js';
import type { addL2Resources } from './l2_resources.js';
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

test.each(['https://gateway.example', 'https://gateway.example/'])(
  'publication and resolver cutover agree for gateway %s and preserve old deployments',
  async base => {
    const context = {
      spec: { ...spec, manifest: { ...spec.manifest, resolverGatewayUrl: base } },
      contracts: predictEnvironment(spec).contracts,
      signer: () => Promise.resolve({ identity: {}, account: { address: historic.relayerAddress } }),
      secret: () => Promise.resolve({ identity: {}, value: () => `0x${'00'.repeat(31)}01` }),
    } as unknown as DesiredContext;
    const primary = {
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
      inputs: { fpcBeneficiary: historic.fpcBeneficiary, token: '0x0000000000000000000000000000000000001240' },
      config: {
        rollupVersion: historic.rollupVersion,
        claimFpc: { salt: historic.fpcBeneficiarySalt },
        relayer: { signer: { address: historic.relayerAddress } },
      },
    };
    const label = {
      ...primary,
      tokens: [{ name: 'dai', primary: true, inputs: primary.inputs, predicted: primary.predicted, l2: primary.l2 }],
    } as unknown as ResolvedLabel;
    const resources = new Resources();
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
    const manifest = addManifestResource(resources, context, new Map([['v10', label]]), options);
    const l2 = { accounts: new Map([['resolver', { address: historic.l2SipaBroadcaster }]]) } as unknown as Awaited<
      ReturnType<typeof addL2Resources>
    >;
    const cutoverId = await addCutover(resources, context, label, l2, []);
    const cutover = resources.byId.get(cutoverId)!.declaration.inputs as {
      target: { url: string; oxidePortal: string };
    };
    const before: DeploymentEnvManifest = { schemaVersion: '4', deployments: [historic] };
    const after = (await manifest.intended(before))!;
    const current = after.deployments.find(entry => entry.label === 'v10')!;
    expect(current.token).toBe('0x0000000000000000000000000000000000001240');
    expect(current.resolverGatewayUrl).toBe('https://gateway.example/{sender}/{data}.json');
    expect(current.resolverGatewayUrl).toBe(cutover.target.url);
    expect(current.portal.toLowerCase()).toBe(cutover.target.oxidePortal.toLowerCase());
    expect(after.deployments.find(entry => entry.label === 'v9')).toEqual(historic);
    expect(before.deployments).toEqual([historic]);
    expect(await manifest.intended(after)).toEqual(after);
  },
);
