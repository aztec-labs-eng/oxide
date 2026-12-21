import { Buffer32 } from '@aztec-labs/foundation/buffer';

import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';
import { EncryptionPublicKey } from '@oxide/oxide-lib/encryption.js';

import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  type DynamoDBClient,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  type Hex,
  TransactionNotFoundError,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  parseAbiItem,
  parseTransaction,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { L1LeaseLost, L1SenderLock } from './l1_lock.js';
import { type JobRecord, type RegistrarPorts, type RegistryBinding, registerHost } from './registrar.js';
import { TeeRegistryAdapter } from './tee_registry.js';
import type { HostRelease } from './verification.js';

const privateKey = `0x${'22'.repeat(32)}` as Hex;
const account = privateKeyToAccount(privateKey);
const registryAddress = `0x${'11'.repeat(20)}` as Hex;
const document = readFileSync(new URL('../fixtures/nitro-attestation.cose', import.meta.url));
const key = (n: number) => new Buffer32(Buffer.alloc(32, n));
const pcr0Hash = key(5);
const teeAdded = parseAbiItem(
  'event TEEAdded(address indexed tee, bytes32 pubKeyX, bytes32 pubKeyY, bytes32 encKeyHash, bytes32 messageKey, uint256 index)',
);

/** The DynamoDB conditions are atomic; failed renewals and nonce mining are driven by the test clock. */
function fleet() {
  let now = 1_800_000_000_000;
  let minedNonce = 0;
  let finalizedNonce = 0;
  let broadcasts = 0;
  let waits = 0;
  const records = new Map<string, JobRecord>();
  const bindings = new Map<string, RegistryBinding>();
  const receipts = new Map<Hex, TransactionReceipt>();
  const db = {
    row: undefined as { token: string; expiresAt: number } | undefined,
    async send(command: PutItemCommand | UpdateItemCommand | DeleteItemCommand) {
      const i = command.input;
      const values = i.ExpressionAttributeValues!;
      const fail = () => {
        throw new ConditionalCheckFailedException({ message: 'condition failed', $metadata: {} });
      };
      if (command instanceof PutItemCommand) {
        if (this.row && this.row.expiresAt >= Number(values[':now'].N)) fail();
        this.row = { token: command.input.Item!.LeaseToken.S!, expiresAt: Number(command.input.Item!.ExpiresAt.N) };
      } else if (command instanceof UpdateItemCommand) {
        if (!this.row || this.row.token !== values[':token'].S || this.row.expiresAt < Number(values[':now'].N)) fail();
        this.row!.expiresAt = Number(values[':expires'].N);
      } else if (command instanceof DeleteItemCommand) {
        if (this.row?.token !== values[':token'].S) fail();
        this.row = undefined;
      }
      return {};
    },
  };

  function host(n: number) {
    let lapseAfterJournal = false;
    const attestationTimeMs = now - 1000;
    const userData = {
      publicKeyX: key(n),
      publicKeyY: key(n + 1),
      encryptionPublicKey: new EncryptionPublicKey(Buffer.alloc(EncryptionPublicKey.SIZE, n + 2)),
    };
    const teeAddress = ethAddressFromSecpPublicKey({ x: userData.publicKeyX, y: userData.publicKeyY }).toString();
    const attestation = { attestation: document, userData };
    const lock = new L1SenderLock(
      db as unknown as DynamoDBClient,
      'fleet-lock',
      account.address,
      `task-${n}`,
      {},
      () => now,
    );
    const registry = new TeeRegistryAdapter(
      'http://localhost',
      privateKey,
      {
        address: registryAddress,
        deploymentBlock: 1n,
        codeHash: `0x${'33'.repeat(32)}`,
        l1ChainId: 1,
        rollupVersion: '1',
      },
      () => lock.assertHeld(),
    );
    Object.assign(registry, {
      assertTopology: async () => {},
      stageAttestation: async () => {},
      getBinding: async (tee: string) => bindings.get(tee),
      public: {
        getTransactionCount: async ({ address, blockTag }: { address: string; blockTag: string }) => {
          assert.equal(address, account.address);
          assert.equal(blockTag, 'finalized');
          return finalizedNonce;
        },
        getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
          const receipt = receipts.get(hash);
          if (!receipt) throw new TransactionReceiptNotFoundError({ hash });
          return receipt;
        },
        getTransaction: async ({ hash }: { hash: Hex }) => {
          if (!receipts.has(hash)) throw new TransactionNotFoundError({ hash });
          return { hash };
        },
        waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
          waits++;
          const receipt = receipts.get(hash);
          if (!receipt) throw new Error('receipt timeout');
          return receipt;
        },
      },
      wallet: {
        prepareTransactionRequest: async ({ data }: { data: Hex }) => ({
          type: 'legacy',
          chainId: 1,
          nonce: minedNonce,
          to: registryAddress,
          gas: 1_000_000n,
          gasPrice: 1n,
          value: 0n,
          data,
        }),
        signTransaction: async (request: Parameters<typeof account.signTransaction>[0]) =>
          account.signTransaction(request),
        sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
          broadcasts++;
          const tx = parseTransaction(serializedTransaction);
          if (tx.nonce! < minedNonce) throw new Error('nonce too low');
          assert.equal(tx.nonce, minedNonce);
          minedNonce++;
          const hash = keccak256(serializedTransaction);
          bindings.set(teeAddress, {
            keys: {
              publicKeyX: userData.publicKeyX,
              publicKeyY: userData.publicKeyY,
              encKeyHash: userData.encryptionPublicKey.hash(),
            },
          });
          receipts.set(hash, {
            status: 'success',
            logs: [
              {
                address: registryAddress,
                topics: encodeEventTopics({ abi: [teeAdded], eventName: 'TEEAdded', args: { tee: teeAddress } }),
                data: encodeAbiParameters(
                  [
                    { type: 'bytes32' },
                    { type: 'bytes32' },
                    { type: 'bytes32' },
                    { type: 'bytes32' },
                    { type: 'uint256' },
                  ],
                  [
                    userData.publicKeyX.toString(),
                    userData.publicKeyY.toString(),
                    userData.encryptionPublicKey.hash().toString(),
                    `0x${'44'.repeat(32)}`,
                    7n,
                  ],
                ),
              },
            ],
          } as TransactionReceipt);
          return hash;
        },
      },
    });
    const input = {
      instanceId: `i-${n}`,
      releaseId: 'release-one',
      hostReleaseSha256: 'a'.repeat(64),
      hostRelease: {} as HostRelease,
    };
    const ports: RegistrarPorts = {
      now: () => now,
      verify: () => ({ teeAddress, pcr0Hash, attestation, attestationTimeMs }),
      host: { fetchAttestation: async () => attestation, probeSealed: async () => {} },
      registry,
      l1Lock: lock,
      l2: {
        assertTopology: async () => {},
        waitForCheckpointedMessage: async () => {},
      },
      store: {
        load: async id => records.get(id),
        save: async record => {
          records.set(record.instanceId, record);
          if (lapseAfterJournal && record.pendingL1RegistrationHash) {
            lapseAfterJournal = false;
            now += 180_001;
          }
        },
      },
    };
    return {
      input,
      ports,
      lapseDuringJournal: () => {
        lapseAfterJournal = true;
      },
    };
  }
  return {
    host,
    records,
    db,
    finalize: () => {
      finalizedNonce = minedNonce;
    },
    broadcasts: () => broadcasts,
    waits: () => waits,
  };
}

test('real registrar and TeeRegistry adapter recover a journal stranded by lease loss after a second host consumes its nonce', async () => {
  const f = fleet();
  const a = f.host(1);
  const b = f.host(7);
  a.lapseDuringJournal();
  await assert.rejects(registerHost(a.input, a.ports), L1LeaseLost);
  const stranded = f.records.get(a.input.instanceId)!;
  assert.equal(parseTransaction(stranded.pendingL1RawTransaction as Hex).nonce, 0);
  assert.equal(f.broadcasts(), 0);
  assert.equal(f.db.row, undefined);

  assert.equal((await registerHost(b.input, b.ports)).phase, 'admitted');
  assert.equal(f.broadcasts(), 1);
  // Before finality there is no proof that A's nonce is dead. Preserve its exact journal.
  await assert.rejects(registerHost(a.input, a.ports), /nonce too low/);
  assert.equal(f.records.get(a.input.instanceId)?.pendingL1RegistrationHash, stranded.pendingL1RegistrationHash);
  assert.equal(f.waits(), 1); // Only B waited for its successful receipt.
  assert.equal(f.db.row, undefined);

  f.finalize();
  const recovered = await registerHost(a.input, a.ports);
  assert.equal(recovered.phase, 'admitted');
  assert.notEqual(recovered.l1?.transactionHash, stranded.pendingL1RegistrationHash);
  assert.equal(recovered.pendingL1RegistrationHash, undefined);
  assert.equal(recovered.pendingL1RawTransaction, undefined);
  assert.equal(f.broadcasts(), 3); // B, A's rejected old raw transaction, then A at a fresh nonce.
  assert.equal(f.waits(), 2);
  assert.equal(f.db.row, undefined);
});
