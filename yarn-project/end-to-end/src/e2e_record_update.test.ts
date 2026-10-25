import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  CANONICAL_ENTRY_POINT_V08,
  EntryPointAbi,
  ErrorsAbi,
  NamePortalAbi,
  OxidePortalAbi,
  encodeR1UserOpSignature,
  encodeSetUserRecord,
  getAccountNonce,
  getUserRecord,
  readMetadataStateHash,
  readNameOf,
  readUserAddress,
  resolveWithProof,
  userRecordStateHash,
} from '@oxide/l1-contracts';
import { MetadataV2RegistryAbi } from '@oxide/l1-contracts/abis/MetadataV2Registry.js';
import {
  type RecordUpdate,
  type RecordUpdateResult,
  readRecordUpdateResult,
} from '@oxide/oxide-client/record_update.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { generateResolutionProof } from '@oxide/resolver-proof';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  type Hex,
  bytesToHex,
  createWalletClient,
  decodeAbiParameters,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  getContract,
  http,
  keccak256,
  parseAbiParameters,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { getL1RpcUrl } from './test_utils/l1/l1.js';
import {
  MetadataMigrationHarness,
  type MigrationScenario,
  RELAYER_ADDRESS,
  type RecordMigrationFixture,
  nameNotificationContentHash,
  waitForOperationStatus,
} from './test_utils/migration/metadata_migration.js';
import {
  CIRCUIT_RESOLVER_PRIVATE_KEY,
  RESOLVER_OPERATOR_PUBLIC_KEY,
  USER_PUBLIC_KEY,
} from './test_utils/resolver/name_resolution.js';

const TIMEOUT = 600_000;
const logger = getLogger();

/**
 * Migrations of a tag-only account, with no funds at all, by a record update: the account's passkey signs one zero-fee
 * user operation that writes the record and notifies L2. Nothing pays the relayer.
 *
 * | Rollup | Schema  | The record update                                                   |
 * | ------ | ------- | ------------------------------------------------------------------- |
 * | new    | current | overwrites the existing record                                      |
 * | new    | v2      | writes the record into the new registry of a new schema             |
 * | same   | v2      | changes the schema, and keeps the L2 address and the rollup version |
 */
const RECORD_CASES = [
  { rollup: 'new', schema: 'current', accountIndex: 1 },
  { rollup: 'new', schema: 'v2', accountIndex: 2 },
  { rollup: 'same', schema: 'v2', accountIndex: 3 },
] as const satisfies readonly MigrationScenario[];

describe('e2e_record_update', () => {
  let harness: MetadataMigrationHarness;
  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    harness = await MetadataMigrationHarness.create();
  }, TIMEOUT);

  afterAll(async () => {
    await harness?.teardown();
  });

  it.each(RECORD_CASES)(
    'rewrites the $schema record on the $rollup rollup with one zero-fee user operation, from no funds',
    async scenario => {
      const { setup, publicClient } = harness;
      const fixture = await harness.prepareRecordMigration(scenario);
      await expectNoFunds(harness, fixture);
      const relayerBalanceBefore = await fixture.source.token.read.balanceOf([RELAYER_ADDRESS]);
      const relayer = await harness.startRelayer(fixture);
      try {
        const fromBlock = await publicClient.getBlockNumber();
        const update = await harness.recordUpdate(fixture);
        const operation = await harness.recordUpdateOperation(fixture, update);
        expect(await readRecordUpdateResult(publicClient, update, { fromBlock })).toEqual({
          status: 'not-run',
          nonceUsed: false,
        });
        const operationId = computeL1OperationId(operation);
        const { receipt } = await harness.broadcastRecordUpdate(fixture, operation);
        const executed = await waitForOperationStatus(relayer, operationId, 'Record update', 'executed');
        expect(executed.l2TxHash).toBe(receipt.txHash.toString());
        const result = await readRecordUpdateResult(publicClient, update, { fromBlock });
        await harness.logRecordUpdateGas(succeeded(result).txHash, update, `${scenario.schema}-${scenario.rollup}`);
        await expectRecordUpdated(harness, fixture, update, result, scenario.schema);
        // The relayer got no payout, and the account paid nothing.
        expect(await fixture.source.token.read.balanceOf([RELAYER_ADDRESS])).toBe(relayerBalanceBefore);
        await expectNoFunds(harness, fixture);
        expect(
          await getContract({
            address: fixture.destination.portal.address.toString() as Hex,
            abi: OxidePortalAbi,
            client: publicClient,
          }).getEvents.Deposit({}, { fromBlock: 0n }),
        ).toHaveLength(0);
        expect(await fixture.source.token.getEvents.Transfer({ to: fixture.owner }, { fromBlock: 0n })).toHaveLength(0);
        expect(await fixture.source.token.getEvents.Transfer({ from: fixture.owner }, { fromBlock: 0n })).toHaveLength(
          0,
        );
        relayer.assertHealthy();
        // Each relayer reads broadcasts from the proven tip, so this keeps the broadcast from the next case's relayer.
        await setup.waitForReceiptProven(receipt);
      } finally {
        await relayer.stop();
      }
      await expectDestinationResolves(harness, fixture, scenario.accountIndex);
    },
  );

  it(
    'reports a record update whose account call fails, and the account recovers with a new signature',
    async () => {
      const { setup, publicClient, rollupVersion, notification } = harness;
      const fixture = await harness.prepareRecordMigration({ rollup: 'new', schema: 'current', accountIndex: 4 });
      const { owner, sourceRegistry, sourceRecord, recipient, namePortal, nameHash, bootstrap, destination } = fixture;
      const relayer = await harness.startRelayer(fixture);
      try {
        // A public key that is not on the curve makes the registry write revert, so the simulation refuses it.
        const record = { ...fixture.record, publicKey: { x: 5n, y: fixture.record.publicKey.y } };
        const failing = await harness.recordUpdate(fixture, {
          record,
          write: { data: encodeSetUserRecord(owner, record), stateHash: userRecordStateHash(record) },
        });
        await expect(harness.recordUpdateOperation(fixture, failing)).rejects.toThrow(
          /AccountMetadataRegistry__InvalidPublicKey/,
        );
        // The test encodes the operation itself. This stands for a change of the chain between the simulation and
        // the relay.
        const signature = encodeR1UserOpSignature(failing.keyIndex, harness.signRecordUpdate(fixture, failing));
        const handleOps = encodeFunctionData({
          abi: EntryPointAbi,
          functionName: 'handleOps',
          args: [[{ ...failing.userOp, signature }], owner],
        });
        const operation: BroadcastL1Operation = {
          target: EthAddress.fromString(CANONICAL_ENTRY_POINT_V08),
          payoutToken: EthAddress.fromString(destination.token.address),
          calldata: Buffer.from(handleOps.slice(2), 'hex'),
          condition: L1OperationCondition.immediate(),
        };
        const fromBlock = await publicClient.getBlockNumber();
        await harness.broadcastRecordUpdate(fixture, operation);
        await waitForOperationStatus(relayer, computeL1OperationId(operation), 'Failing record update', 'executed');

        // The relayer's transaction succeeded, but the account call failed and used the nonce.
        const failed = await readRecordUpdateResult(publicClient, failing, { fromBlock });
        if (failed.status !== 'failed') {
          throw new Error(`The failing record update reported ${failed.status}`);
        }
        expect(decodeErrorResult({ abi: ErrorsAbi, data: failed.revertReason }).errorName).toBe(
          'AccountMetadataRegistry__InvalidPublicKey',
        );
        expect(await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, owner)).toBe(failing.userOp.nonce + 1n);
        expect(await getUserRecord(publicClient, sourceRegistry, owner)).toEqual(sourceRecord);
        expect(await harness.nameNotifications(fixture)).toHaveLength(0);

        logger.info('An operator pays for the name notification on L1');
        const operator = privateKeyToAccount(generatePrivateKey());
        await setup.context.cheatCodes.eth.setBalance(EthAddress.fromString(operator.address), 10n ** 18n);
        const operatorClient = createWalletClient({
          account: operator,
          chain: setup.context.deployL1ContractsValues.l1Client.chain,
          transport: http(getL1RpcUrl(setup)),
        });
        const notifyHash = await operatorClient.writeContract({
          address: namePortal,
          abi: NamePortalAbi,
          functionName: 'notify',
          args: [owner, notification.address.toString() as Hex, rollupVersion],
        });
        expect((await publicClient.waitForTransactionReceipt({ hash: notifyHash })).status).toBe('success');
        const [notified] = await harness.nameNotifications(fixture);
        await setup.makeInboxMessageConsumable(Fr.fromString(notified.args.key!));
        await notification.methods
          .consume(
            nameNotificationContentHash(bootstrap.address, nameHash),
            EthAddress.fromString(namePortal),
            notified.args.index!,
          )
          .send({ from: recipient });

        logger.info('The wallet signs the record update again, with the new nonce');
        const retry = await harness.sendRecordUpdate(fixture);
        expect(retry.update.userOp.nonce).toBe(failing.userOp.nonce + 1n);
        await waitForOperationStatus(relayer, retry.operationId, 'Record update after a failure', 'executed');
        const result = await readRecordUpdateResult(publicClient, retry.update, { fromBlock });
        expect(result).toMatchObject({ status: 'succeeded', recordHeld: true });
        expect(await getUserRecord(publicClient, sourceRegistry, owner)).toEqual(fixture.record);
        relayer.assertHealthy();
        await setup.waitForReceiptProven(retry.receipt);
      } finally {
        await relayer.stop();
      }
    },
    TIMEOUT,
  );

  it(
    'broadcasts a record update that never ran again, with the same signature',
    async () => {
      const { setup, publicClient } = harness;
      const fixture = await harness.prepareRecordMigration({ rollup: 'new', schema: 'current', accountIndex: 5 });
      const update = await harness.recordUpdate(fixture);
      const operation = await harness.recordUpdateOperation(fixture, update);
      const operationId = computeL1OperationId(operation);
      const fromBlock = await publicClient.getBlockNumber();
      // No relayer runs. A relayer starts from the proven tip, so no relayer reads this broadcast.
      const { receipt: missed } = await harness.broadcastRecordUpdate(fixture, operation);
      await setup.waitForReceiptProven(missed);
      const relayer = await harness.startRelayer(fixture);
      try {
        expect(await readRecordUpdateResult(publicClient, update, { fromBlock })).toEqual({
          status: 'not-run',
          nonceUsed: false,
        });
        const { receipt } = await harness.broadcastRecordUpdate(fixture, operation);
        const executed = await waitForOperationStatus(
          relayer,
          operationId,
          'Record update broadcast again',
          'executed',
        );
        expect(executed.l2TxHash).toBe(receipt.txHash.toString());
        expect(await readRecordUpdateResult(publicClient, update, { fromBlock })).toMatchObject({
          status: 'succeeded',
          recordHeld: true,
        });
        relayer.assertHealthy();
        await setup.waitForReceiptProven(receipt);
      } finally {
        await relayer.stop();
      }
    },
    TIMEOUT,
  );
});

/** The result of a record update that succeeded, or throw. */
function succeeded(result: RecordUpdateResult) {
  if (result.status !== 'succeeded') {
    throw new Error(`The record update reported ${result.status}`);
  }
  return result;
}

/** The tag-only account holds nothing: no ETH and no tokens on L1, and no portal funds on L1 or L2. */
async function expectNoFunds(harness: MetadataMigrationHarness, fixture: RecordMigrationFixture): Promise<void> {
  const { owner, source, destination, sourceRecipient, recipient } = fixture;
  expect(await harness.publicClient.getBalance({ address: owner })).toBe(0n);
  expect(await source.token.read.balanceOf([owner])).toBe(0n);
  expect(await source.getPortalBalance()).toBe(0n);
  expect(await destination.getPortalBalance()).toBe(0n);
  expect(await source.getPrivateBalance(sourceRecipient)).toBe(0n);
  expect(await destination.getPrivateBalance(recipient)).toBe(0n);
}

/**
 * Checks the record after a record update: the record, its state hash, the name, and one name notification that L2
 * consumes. Also checks the user operation: it used the nonce and cost nothing.
 */
async function expectRecordUpdated(
  harness: MetadataMigrationHarness,
  fixture: RecordMigrationFixture,
  update: RecordUpdate,
  result: RecordUpdateResult,
  schema: MigrationScenario['schema'],
): Promise<void> {
  const { publicClient, rollupVersion, nameRegistry, notification, setup } = harness;
  const { owner, nameHash, destinationRegistry, sourceRegistry, sourceRecord, controller, record, tag, metadata } =
    fixture;
  const { txHash, notification: notified } = succeeded(result);
  expect(result).toMatchObject({ recordHeld: true });
  expect(await getUserRecord(publicClient, destinationRegistry, owner)).toEqual(record);
  expect(await readMetadataStateHash(publicClient, controller, owner)).toBe(keccak256(metadata));
  if (schema === 'v2') {
    expect(
      await publicClient.readContract({
        address: destinationRegistry,
        abi: MetadataV2RegistryAbi,
        functionName: 'migrationTags',
        args: [owner],
      }),
    ).toBe(tag);
    expect(await getUserRecord(publicClient, sourceRegistry, owner)).toEqual(sourceRecord);
  } else {
    expect(destinationRegistry).toBe(sourceRegistry);
  }
  expect(await readNameOf(publicClient, nameRegistry, owner)).toBe(nameHash);
  expect(await readUserAddress(publicClient, nameRegistry, nameHash)).toBe(owner);
  expect(await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, owner)).toBe(update.userOp.nonce + 1n);

  // The relayer sent the operation through its OperationExecutor, and the EntryPoint charged the account nothing.
  const tx = await publicClient.getTransaction({ hash: txHash });
  expect(getAddress(tx.from)).toBe(getAddress(RELAYER_ADDRESS));
  expect(getAddress(tx.to!)).toBe(getAddress(fixture.executor.toString()));
  const [execution] = await publicClient.getContractEvents({
    address: CANONICAL_ENTRY_POINT_V08,
    abi: EntryPointAbi,
    eventName: 'UserOperationEvent',
    args: { userOpHash: update.userOpHash },
    fromBlock: 0n,
  });
  expect(execution.args.success).toBe(true);
  expect(execution.args.actualGasCost).toBe(0n);

  const notifications = await harness.nameNotifications(fixture);
  expect(notifications).toHaveLength(1);
  const [{ args }] = notifications;
  expect(args.nameHash).toBe(nameHash);
  expect(args.l2Recipient).toBe(notification.address.toString());
  expect(args.rollupVersion).toBe(rollupVersion);
  expect({ key: args.key, index: args.index }).toEqual(notified);
  await setup.makeInboxMessageConsumable(Fr.fromString(notified.key));
  const consume = () =>
    notification.methods.consume(
      nameNotificationContentHash(fixture.bootstrap.address, nameHash),
      EthAddress.fromString(fixture.namePortal),
      notified.index,
    );
  await consume().send({ from: fixture.recipient });
  await expect(consume().simulate({ from: fixture.recipient })).rejects.toThrow(
    /L1-to-L2 message is already nullified/,
  );
}

/** The destination resolver resolves the account's name to the deposit SIPA of today's resolution. */
async function expectDestinationResolves(
  harness: MetadataMigrationHarness,
  fixture: Pick<
    RecordMigrationFixture,
    'recipient' | 'owner' | 'implementations' | 'forwardingTable' | 'record' | 'nameHash'
  >,
  accountIndex: number,
): Promise<void> {
  const { publicClient } = harness;
  const { recipient, record, nameHash } = fixture;
  logger.info('Generating and verifying the destination resolver response');
  const resolver = await harness.destinationResolver();
  const { day, commitment, predicted } = await harness.expectedResolution(fixture, accountIndex);
  const proof = await generateResolutionProof({
    day,
    nonce: accountIndex,
    userPublicKey: USER_PUBLIC_KEY,
    resolverPublicKey: RESOLVER_OPERATOR_PUBLIC_KEY,
    userL2Address: recipient,
    resolverPrivateKey: CIRCUIT_RESOLVER_PRIVATE_KEY,
  });
  expect(proof.publicInputs[0]).toBe(commitment);
  expect(proof.publicInputs[6]).toBe(record.l2Address);
  const response = encodeAbiParameters(parseAbiParameters('bytes,bytes32[],address'), [
    bytesToHex(proof.proof),
    proof.publicInputs,
    predicted,
  ]);
  const resolved = await resolveWithProof(
    publicClient,
    resolver,
    response,
    encodeAbiParameters(parseAbiParameters('bytes32, bool'), [nameHash, false]),
  );
  expect(decodeAbiParameters(parseAbiParameters('address'), resolved)[0]).toBe(predicted);
}
