import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { expect, test } from '@jest/globals';
import type { Hex, TransactionSerializable } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import type { DesiredContext } from './context.js';
import { addTestFunding } from './funding.js';
import type { ResolvedLabel } from './resolve.js';
import { Resources } from './resources.js';

const ENVIRONMENT_TOKEN = `0x${'22'.repeat(20)}`;
const OTHER_TOKEN = `0x${'44'.repeat(20)}`;

function fundingContext(): DesiredContext {
  return {
    spec: { environment: 'staging', l1: { chainId: '11155111', token: { address: ENVIRONMENT_TOKEN }, deployer: {} } },
    signer: () => Promise.resolve({ identity: {}, account: {}, wallet: {} }),
  } as unknown as DesiredContext;
}

async function fixture(writeFailure = false) {
  const key = privateKeyToAccount(`0x${'11'.repeat(32)}`);
  const records = new Map<string, string>();
  let broadcasts = 0;
  let confirmed = false;
  const missing = (name: string) => Object.assign(new Error(name), { name });
  const context = {
    spec: {
      environment: 'staging',
      l1: { chainId: '11155111', token: { address: `0x${'22'.repeat(20)}` }, deployer: {} },
      manifest: { kmsKeyArn: 'key' },
    },
    signer: () =>
      Promise.resolve({
        identity: { address: key.address.toLowerCase(), key: { version: '1' } },
        account: key,
        wallet: {
          chain: { id: 11155111 },
          prepareTransactionRequest: (request: { to: Hex; data: Hex }) =>
            Promise.resolve({
              type: 'eip1559',
              chainId: 11155111,
              to: request.to,
              data: request.data,
              nonce: 0,
              gas: 100000n,
              maxFeePerGas: 20n,
              maxPriorityFeePerGas: 1n,
            } as TransactionSerializable),
        },
      }),
    aws: {
      ssm: {
        send: (command: unknown) => {
          if (command instanceof GetParameterCommand) {
            return records.has(command.input.Name!)
              ? Promise.resolve({ Parameter: { Value: records.get(command.input.Name!) } })
              : Promise.reject(missing('ParameterNotFound'));
          }
          if (command instanceof PutParameterCommand) {
            if (writeFailure) {
              return Promise.reject(missing('AccessDeniedException'));
            }
            records.set(command.input.Name!, command.input.Value!);
            return Promise.resolve({});
          }
          return Promise.reject(new Error('Unexpected SSM command'));
        },
      },
    },
    client: {
      getTransactionCount: () => Promise.resolve(0),
      getTransactionReceipt: () =>
        confirmed ? Promise.resolve({ status: 'success' }) : Promise.reject(missing('TransactionReceiptNotFoundError')),
      sendRawTransaction: () => {
        broadcasts++;
        confirmed = true;
        return Promise.reject(new Error('Lost successful broadcast response'));
      },
    },
  } as unknown as DesiredContext;
  const label = {
    version: 'v10',
    config: { testFunding: { epoch: 0, depositAmount: '100', withdrawalAmount: '0' } },
    inputs: { token: ENVIRONMENT_TOKEN },
    predicted: { addresses: { depositSubsidy: `0x${'33'.repeat(20)}` } },
  } as unknown as ResolvedLabel;
  const resources = new Resources();
  const ids = await addTestFunding(resources, context, label, []);
  return { context, label, records, resource: resources.byId.get(ids[0])!, broadcasts: () => broadcasts };
}

test('funding retry recovers a lost successful reply without minting again', async () => {
  const f = await fixture();
  expect((await f.resource.observe()).complete).toBe(false);
  await f.resource.apply!();
  expect((await f.resource.observe()).complete).toBe(true);
  await f.resource.apply!();
  expect(f.broadcasts()).toBe(1);
  expect(f.records.size).toBe(1);
});

test('funding never broadcasts when its durable signed transaction cannot be stored', async () => {
  const f = await fixture(true);
  await expect(f.resource.apply!()).rejects.toThrow('AccessDeniedException');
  expect(f.broadcasts()).toBe(0);
});

test('a changed funding amount cannot reuse the earlier signed transaction', async () => {
  const f = await fixture();
  await f.resource.apply!();
  f.label.config.testFunding!.depositAmount = '101';
  const other = new Resources();
  const [id] = await addTestFunding(other, f.context, f.label, []);
  await expect(other.byId.get(id)!.observe()).rejects.toThrow('differs from the reviewed call');
  expect(f.broadcasts()).toBe(1);
});

const ADDRESSES = {
  depositSubsidy: `0x${'51'.repeat(20)}`,
  withdrawalSubsidy: `0x${'52'.repeat(20)}`,
  proverSubsidy: `0x${'53'.repeat(20)}`,
};

async function fundedRecipients(labelToken: string, existing?: Record<string, unknown>): Promise<string[]> {
  const label = {
    version: 'v11',
    config: { testFunding: { epoch: 0, depositAmount: '100', withdrawalAmount: '100' }, existing },
    inputs: { token: labelToken },
    predicted: { addresses: ADDRESSES },
  } as unknown as ResolvedLabel;
  const resources = new Resources();
  const ids = await addTestFunding(resources, fundingContext(), label, []);
  return ids.map(id => String((resources.byId.get(id)!.declaration.inputs as { target: string }).target));
}

test('test funding funds every subsidy of a label whose token is the environment token', async () => {
  await expect(fundedRecipients(ENVIRONMENT_TOKEN)).resolves.toEqual(Object.values(ADDRESSES));
});

test('test funding funds only the subsidies that pay the environment token', async () => {
  // The pipeline builds the deposit and prover subsidies for the label's token; the bound withdrawal subsidy pays
  // the environment token that its checks name.
  const existing = {
    withdrawalSubsidy: {
      address: ADDRESSES.withdrawalSubsidy,
      codeHash: `0x${'aa'.repeat(32)}`,
      checks: { TOKEN: ENVIRONMENT_TOKEN },
    },
  };
  await expect(fundedRecipients(OTHER_TOKEN, existing)).resolves.toEqual([ADDRESSES.withdrawalSubsidy]);
  await expect(fundedRecipients(OTHER_TOKEN)).resolves.toEqual([]);
});
