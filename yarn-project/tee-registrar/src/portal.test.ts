import { Buffer32 } from '@aztec/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type Hex,
  TransactionNotFoundError,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  parseAbiItem,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { PortalAdapter } from './portal.js';
import { L1RegistrationNonceConsumed } from './registrar.js';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const attestation = readFileSync(path.join(packageDir, 'fixtures/nitro-attestation.cose'));
const address = `0x${'11'.repeat(20)}` as Hex;

test('staging waits for one receipt per dependent write', async () => {
  const sent: string[] = [];
  const waits: { hash: Hex; confirmations: number }[] = [];
  const adapter = new PortalAdapter('http://localhost', `0x${'22'.repeat(32)}`, address, 0n, `0x${'33'.repeat(32)}`);
  Object.assign(adapter, {
    public: {
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'TEE_CERT_MANAGER' || functionName === 'TEE_NITRO_VALIDATOR') return address;
        if (functionName === 'verifiedAttestationLeaf') return `0x${'00'.repeat(32)}`;
        return '0x';
      },
      waitForTransactionReceipt: async ({ hash, confirmations }: { hash: Hex; confirmations: number }) => {
        waits.push({ hash, confirmations });
        return { status: 'success', logs: [] };
      },
    },
    wallet: {
      writeContract: async ({ functionName }: { functionName: string }) => {
        sent.push(functionName);
        return `0x${sent.length.toString(16).padStart(64, '0')}` as Hex;
      },
    },
  });

  await adapter.stageAttestation({ attestation, userData: {} as AttestationData['userData'] });

  assert.deepEqual(sent, [
    ...getCertStagingEntries(attestation).ca.map(() => 'verifyTeeCACert'),
    'verifyTeeClientCert',
    'verifyTeeAttestationHash',
    'verifyTeeAttestationSig',
  ]);
  assert.deepEqual(
    waits.map(wait => wait.confirmations),
    sent.map(() => 1),
  );
});

const account = privateKeyToAccount(`0x${'22'.repeat(32)}`);
const key = (n: number) => new Buffer32(Buffer.alloc(32, n));
const hostAttestation: AttestationData = {
  attestation,
  userData: { publicKeyX: key(1), publicKeyY: key(2), encPubKeyX: key(3), encPubKeyY: key(4) },
};
const signed = await account.signTransaction({
  type: 'legacy',
  chainId: 1,
  to: address,
  nonce: 0,
  gas: 100_000n,
  gasPrice: 1n,
  value: 0n,
});
const hash = keccak256(signed);

function successfulReceipt(): TransactionReceipt {
  const event = parseAbiItem(
    'event TEEAdded(address indexed tee, bytes32 pubKeyX, bytes32 pubKeyY, bytes32 encPubKeyX, bytes32 encPubKeyY, bytes32 messageKey, uint256 index)',
  );
  return {
    status: 'success',
    logs: [
      {
        address,
        topics: encodeEventTopics({ abi: [event], eventName: 'TEEAdded', args: { tee: address } }),
        data: encodeAbiParameters(
          [
            { type: 'bytes32' },
            { type: 'bytes32' },
            { type: 'bytes32' },
            { type: 'bytes32' },
            { type: 'bytes32' },
            { type: 'uint256' },
          ],
          [key(1).toString(), key(2).toString(), key(3).toString(), key(4).toString(), key(5).toString(), 7n],
        ),
      },
    ],
  } as TransactionReceipt;
}

function recoveryAdapter(beforeSend = async () => {}) {
  const adapter = new PortalAdapter(
    'http://localhost',
    `0x${'22'.repeat(32)}`,
    address,
    0n,
    `0x${'33'.repeat(32)}`,
    beforeSend,
  );
  const calls: string[] = [];
  const rpc = {
    getTransactionCount: async ({ address: sender, blockTag }: { address: string; blockTag: string }) => {
      assert.equal(sender, account.address);
      assert.equal(blockTag, 'finalized');
      calls.push('nonce');
      return 0;
    },
    getTransactionReceipt: async () => {
      calls.push('receipt');
      throw new TransactionReceiptNotFoundError({ hash });
    },
    getTransaction: async () => {
      calls.push('transaction');
      throw new TransactionNotFoundError({ hash });
    },
    waitForTransactionReceipt: async ({ timeout }: { timeout: number }) => {
      assert.equal(timeout, 180_000);
      calls.push('wait');
      throw new Error('receipt timeout');
    },
  };
  const wallet = {
    prepareTransactionRequest: async () => {
      calls.push('prepare');
      return {};
    },
    signTransaction: async () => {
      calls.push('sign');
      return signed;
    },
    sendRawTransaction: async () => {
      calls.push('broadcast');
      return hash;
    },
  };
  Object.assign(adapter, { public: rpc, wallet });
  return { adapter, rpc, wallet, calls };
}

test('a failed lease check after signing prevents the registration journal and broadcast', async () => {
  let checks = 0;
  const f = recoveryAdapter(async () => {
    if (++checks === 1) throw new Error('lease lost');
  });
  await assert.rejects(
    f.adapter.registerTee(hostAttestation, async () => {
      f.calls.push('journal');
    }),
    /lease lost/,
  );
  assert.deepEqual(f.calls, ['prepare', 'sign']);
});

test('lease ownership is checked again after the durable journal and before broadcast', async () => {
  let checks = 0;
  const f = recoveryAdapter(async () => {
    if (++checks === 2) throw new Error('lease lost');
  });
  await assert.rejects(
    f.adapter.registerTee(hostAttestation, async () => {
      f.calls.push('journal');
    }),
    /lease lost/,
  );
  assert.deepEqual(f.calls, ['prepare', 'sign', 'journal']);
});

test('a finalized consumed nonce with no exact receipt stops recovery before rebroadcast or waiting', async () => {
  const f = recoveryAdapter();
  f.rpc.getTransactionCount = async () => 1;
  await assert.rejects(f.adapter.waitForSubmittedRegistration(hash, address, signed), L1RegistrationNonceConsumed);
  assert.deepEqual(f.calls, ['receipt']);
});

test('a missing receipt alone does not clear a transaction whose nonce is still live', async () => {
  const f = recoveryAdapter();
  await assert.rejects(f.adapter.waitForSubmittedRegistration(hash, address, signed), /receipt timeout/);
  assert.deepEqual(f.calls, ['nonce', 'broadcast', 'wait', 'nonce']);
});

test('an RPC error reading the receipt is not proof that a consumed nonce belongs to another transaction', async () => {
  const f = recoveryAdapter();
  f.rpc.getTransactionCount = async () => 1;
  f.rpc.getTransactionReceipt = async () => {
    throw new Error('receipt RPC unavailable');
  };
  await assert.rejects(f.adapter.waitForSubmittedRegistration(hash, address, signed), /receipt RPC unavailable/);
  assert.deepEqual(f.calls, []);
});

test('an unknown rebroadcast failure propagates instead of waiting for an unknown hash', async () => {
  const f = recoveryAdapter();
  f.wallet.sendRawTransaction = async () => {
    f.calls.push('broadcast');
    throw new Error('RPC send unavailable');
  };
  await assert.rejects(f.adapter.waitForSubmittedRegistration(hash, address, signed), /RPC send unavailable/);
  assert.deepEqual(f.calls, ['nonce', 'broadcast', 'nonce', 'transaction']);
});

test('a consumed nonce discovered after receipt timeout is reconciled without another wait', async () => {
  const f = recoveryAdapter();
  let reads = 0;
  f.rpc.getTransactionCount = async () => (++reads === 1 ? 0 : 1);
  await assert.rejects(f.adapter.waitForSubmittedRegistration(hash, address, signed), L1RegistrationNonceConsumed);
  assert.deepEqual(f.calls, ['broadcast', 'wait', 'receipt']);
});

test('a successful exact receipt recovers a consumed nonce without rebroadcasting', async () => {
  const f = recoveryAdapter();
  f.rpc.getTransactionCount = async () => 1;
  Object.assign(f.rpc, { getTransactionReceipt: async () => successfulReceipt() });
  assert.deepEqual(await f.adapter.waitForSubmittedRegistration(hash, address, signed), {
    messageKey: key(5).toString(),
    leafIndex: '7',
    transactionHash: hash,
  });
  assert.deepEqual(f.calls, []);
});

test('an already known exact transaction still waits for and validates its receipt', async () => {
  const f = recoveryAdapter();
  f.wallet.sendRawTransaction = async () => {
    f.calls.push('broadcast');
    throw new Error('already known');
  };
  Object.assign(f.rpc, {
    getTransaction: async () => {
      f.calls.push('transaction');
      return { hash };
    },
    waitForTransactionReceipt: async ({ timeout }: { timeout: number }) => {
      assert.equal(timeout, 180_000);
      f.calls.push('wait');
      return successfulReceipt();
    },
  });
  assert.equal((await f.adapter.waitForSubmittedRegistration(hash, address, signed)).transactionHash, hash);
  assert.deepEqual(f.calls, ['nonce', 'broadcast', 'nonce', 'transaction', 'wait']);
});
