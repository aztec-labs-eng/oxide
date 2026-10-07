import { FeeJuicePortalAbi } from '@aztec-foundation/l1-artifacts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { computeSecretHash } from '@aztec-labs/stdlib/hash';

import { expect, jest, test } from '@jest/globals';
import { type Hex, encodeAbiParameters, encodeEventTopics, encodeFunctionData, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { bridgeAccount, validateBridgeRecord } from './bridge.js';
import type { DesiredContext } from './context.js';
import type { ResolvedLabel } from './resolve.js';

async function fixture() {
  const signer = privateKeyToAccount(`0x${'11'.repeat(32)}`);
  const secret = new Fr(17);
  const hash = (await computeSecretHash(secret)).toString();
  const recipient = new Fr(23).toString();
  const portal = `0x${'12'.repeat(20)}` as Hex;
  const data = encodeFunctionData({
    abi: FeeJuicePortalAbi,
    functionName: 'depositToAztecPublic',
    args: [recipient, 100n, hash],
  });
  const transaction = await signer.signTransaction({
    type: 'eip1559',
    chainId: 11155111,
    nonce: 42,
    gas: 200000n,
    maxFeePerGas: 20n,
    maxPriorityFeePerGas: 1n,
    to: portal,
    data,
  });
  return {
    schema: 1 as const,
    recipient,
    amount: '100',
    chainId: '11155111',
    portal,
    sender: signer.address.toLowerCase(),
    claimSecret: secret.toString(),
    claimSecretHash: hash,
    transaction,
    hash: keccak256(transaction),
  };
}

test('a saved signed bridge must bind the destination, sender, chain, claim and amount before broadcast', async () => {
  const record = await fixture();
  await expect(validateBridgeRecord(record)).resolves.toBeUndefined();
  for (const patch of [
    { portal: `0x${'34'.repeat(20)}` },
    { sender: `0x${'34'.repeat(20)}` },
    { chainId: '1' },
    { amount: '101' },
    { recipient: new Fr(24).toString() },
    { claimSecret: new Fr(18).toString() },
    { claimSecretHash: new Fr(18).toString() },
    { hash: `0x${'00'.repeat(32)}` },
  ]) {
    await expect(validateBridgeRecord({ ...record, ...patch })).rejects.toThrow('does not match');
  }
});

async function observationFixture(record?: Awaited<ReturnType<typeof fixture>>) {
  const expected = record ?? (await fixture());
  const ssm = jest.fn((command: { constructor: { name: string } }) => {
    if (command.constructor.name !== 'GetParameterCommand') {
      throw new Error('Unexpected state mutation');
    }
    if (!record) {
      throw Object.assign(new Error('absent'), { name: 'ParameterNotFound' });
    }
    return Promise.resolve({ Parameter: { Value: JSON.stringify(record) } });
  });
  const signer = jest.fn(() => {
    throw new Error('Unexpected signer access');
  });
  const receipt = jest.fn<() => Promise<unknown>>(() => {
    throw Object.assign(new Error('pending'), { name: 'TransactionReceiptNotFoundError' });
  });
  const broadcast = jest.fn(() => {
    throw new Error('Unexpected broadcast');
  });
  const context = {
    spec: { environment: 'staging', l1: { chainId: expected.chainId, deployer: { address: expected.sender } } },
    aws: { ssm: { send: ssm } },
    signer,
    client: {
      getTransactionReceipt: receipt,
      getBlock: () => Promise.resolve({ number: 100n }),
      getTransactionCount: () => Promise.resolve(42),
      sendRawTransaction: broadcast,
    },
  } as unknown as DesiredContext;
  const label = { config: { rollupVersion: '5' }, network: { feeAssetPortal: expected.portal } } as ResolvedLabel;
  return { context, label, expected, ssm, signer, receipt, broadcast };
}

test('bridge inspection of an absent or pending deposit neither signs nor writes', async () => {
  for (const record of [undefined, await fixture()]) {
    const f = await observationFixture(record);
    await expect(bridgeAccount(f.context, f.label, f.expected.recipient, 100n, 0, true)).resolves.toBeUndefined();
    expect(f.signer).not.toHaveBeenCalled();
    expect(f.broadcast).not.toHaveBeenCalled();
    expect(f.ssm.mock.calls.every(([command]) => command.constructor.name === 'GetParameterCommand')).toBe(true);
  }
});

test('bridge inspection recovers the exact confirmed claim without a write', async () => {
  const f = await observationFixture(await fixture());
  const key = new Fr(45).toString();
  f.receipt.mockResolvedValue({
    status: 'success',
    logs: [
      {
        address: f.expected.portal,
        topics: encodeEventTopics({
          abi: FeeJuicePortalAbi,
          eventName: 'DepositToAztecPublic',
          args: {
            to: f.expected.recipient as Hex,
          },
        }),
        data: encodeAbiParameters(
          [{ type: 'uint256' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }],
          [100n, f.expected.claimSecretHash as Hex, key, 7n],
        ),
      },
    ],
  });
  await expect(bridgeAccount(f.context, f.label, f.expected.recipient, 100n, 0, true)).resolves.toEqual({
    claimAmount: '100',
    claimSecret: f.expected.claimSecret,
    messageHash: key,
    messageLeafIndex: '7',
  });
  expect(f.signer).not.toHaveBeenCalled();
  expect(f.broadcast).not.toHaveBeenCalled();
});

test('bridge inspection refuses a consumed nonce before any deployment write', async () => {
  const f = await observationFixture(await fixture());
  f.context.client.getTransactionCount = jest.fn(() =>
    Promise.resolve(43),
  ) as typeof f.context.client.getTransactionCount;
  await expect(bridgeAccount(f.context, f.label, f.expected.recipient, 100n, 0, true)).rejects.toThrow(
    'nonce was consumed',
  );
  expect(f.signer).not.toHaveBeenCalled();
  expect(f.broadcast).not.toHaveBeenCalled();
});
