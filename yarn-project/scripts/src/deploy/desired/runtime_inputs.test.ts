import { expect, test } from '@jest/globals';

import type { DesiredContext } from './context.js';
import type { addL2Resources } from './l2_resources.js';
import type { ResolvedLabel } from './resolve.js';
import { runtimeInputs } from './runtime_inputs.js';

const address = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const relayer = { signer: { address: address(0x5e), key: { service: 'ssm', name: '/relayer', version: '1' } } };

const inputsFor = (withRelayer: boolean | object, teeRegistry?: string) => {
  const context = {
    spec: {
      environment: 'staging',
      l1: {
        chainId: '11155111',
        rpc: { service: 'ssm', name: '/rpc', version: '1' },
        token: { address: address(1) },
        certManager: { address: address(2) },
        nitroValidator: { address: address(3) },
        priceFeed: { address: address(4) },
      },
    },
    secret: (ref: { name: string }) => Promise.resolve({ identity: { name: ref.name } }),
  } as unknown as DesiredContext;
  const label = {
    version: 'v10',
    predicted: {
      addresses: Object.fromEntries(
        [
          'portal',
          'operationExecutor',
          'firstProverProofSubmitter',
          'depositSIPAImplementation',
          'registrationSIPAImplementation',
          'updateMetadataSIPAImplementation',
          'depositSubsidy',
          'withdrawalSubsidy',
          'proverSubsidy',
          'plainWithdrawalExecutor',
          'fpcFunder',
          'frozenNotes',
          'frozenDeposit',
          'unprocessedDeposit',
        ].map((name, i) => [name, address(0x10 + i)]),
      ),
    },
    inputs: { fpcBeneficiary: address(0x30), registry: address(0x31) },
    l2: { token: { instance: { address: address(0x40) } }, broadcaster: { instance: { address: address(0x41) } } },
    config: {
      claimFpc: { salt: '0x01' },
      aztecNodeUrl: 'https://node.example',
      rollupVersion: '1',
      registrar: { key: { service: 'ssm', name: '/registrar', version: '1' } },
      operator: { key: { service: 'ssm', name: '/operator', version: '1' }, salt: '0x02' },
      resolver: { key: { service: 'ssm', name: '/resolver', version: '1' }, salt: '0x03' },
      ...(withRelayer ? { relayer: withRelayer === true ? relayer : withRelayer } : {}),
    },
  } as unknown as ResolvedLabel;
  const l2 = {
    accounts: new Map([
      ['operator', { address: { toString: () => address(0x50) } }],
      ['resolver', { address: { toString: () => address(0x51) } }],
    ]),
  } as unknown as Awaited<ReturnType<typeof addL2Resources>>;
  return runtimeInputs(context, label, l2, teeRegistry);
};

test('runtime inputs carry the TeeRegistry address only once it is known', async () => {
  const known = await inputsFor(false, address(0x60));
  const unknown = await inputsFor(false);
  expect(known.values['/oxide/staging/versions/v10/tee-registry']).toBe(address(0x60));
  expect(unknown.values).not.toHaveProperty('/oxide/staging/versions/v10/tee-registry');
});

test('runtime inputs carry the relayer address and key only for a label with a relayer', async () => {
  const withRelayer = await inputsFor(true);
  const withoutRelayer = await inputsFor(false);
  expect(withRelayer.values['/oxide/staging/versions/v10/relayer-address']).toBe(relayer.signer.address);
  expect(withRelayer.secrets['/oxide/staging/versions/v10/relayer-key']).toEqual({ name: '/relayer' });
  expect(withoutRelayer.values).not.toHaveProperty('/oxide/staging/versions/v10/relayer-address');
  expect(withoutRelayer.secrets).not.toHaveProperty('/oxide/staging/versions/v10/relayer-key');
  const { '/oxide/staging/versions/v10/relayer-address': _a, ...values } = withRelayer.values;
  const { '/oxide/staging/versions/v10/relayer-key': _k, ...secrets } = withRelayer.secrets;
  expect(withoutRelayer.values).toEqual(values);
  expect(withoutRelayer.secrets).toEqual(secrets);
});

test('runtime inputs carry no relayer address or key for a relayer without a signer', async () => {
  const withoutSigner = await inputsFor({ disableSubmission: true });
  const withoutRelayer = await inputsFor(false);
  expect(withoutSigner.values).toEqual(withoutRelayer.values);
  expect(withoutSigner.secrets).toEqual(withoutRelayer.secrets);
});
