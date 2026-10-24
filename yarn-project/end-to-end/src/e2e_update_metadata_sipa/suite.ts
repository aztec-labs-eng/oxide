import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';

import {
  CANONICAL_ENTRY_POINT_V08,
  EntryPointAbi,
  ErrorsAbi,
  METADATA_UPDATE_SWEEP_FEE,
  NamePortalAbi,
  OxidePortalAbi,
  SIPAAbi,
  encodeDeploySIPA,
  encodeR1UserOpSignature,
  encodeSetUserRecord,
  getAccountNonce,
  getUserRecord,
  oxideAccountPersonalSignDigest,
  readMetadataStateHash,
  readNameOf,
  readUserAddress,
  resolveWithProof,
  userRecordStateHash,
} from '@oxide/l1-contracts';
import { MetadataV2RegistryAbi } from '@oxide/l1-contracts/abis/MetadataV2Registry.js';
import { encodeSipaRecoverERC20, sipaERC20RecoveryDigest } from '@oxide/l1-contracts/sipa_recovery.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import {
  type RecordUpdate,
  type RecordUpdateResult,
  readRecordUpdateResult,
} from '@oxide/oxide-client/record_update.js';
import { fetchSipaEvents } from '@oxide/oxide-client/sipa_events.js';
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

import { getL1RpcUrl, waitForL1 } from '../test_utils/l1/l1.js';
import {
  AMOUNT,
  DOMAIN_OWNER,
  MetadataMigrationHarness,
  type MigrationScenario,
  RELAYER_ADDRESS,
  type RecordMigrationFixture,
  SOURCE_TIP,
  SWEEP_ABI,
  nameNotificationContentHash,
  waitForOperation,
  waitForOperationStatus,
} from '../test_utils/migration/metadata_migration.js';
import {
  CIRCUIT_RESOLVER_PRIVATE_KEY,
  RESOLVER_OPERATOR_PUBLIC_KEY,
  USER_PUBLIC_KEY,
} from '../test_utils/resolver/name_resolution.js';

const TIMEOUT = 600_000;
const logger = getLogger();

/**
 * On a new rollup: each schema with each amount of user funds. On the same rollup, only a new metadata registry makes
 * the account migrate, so those cases use the v2 schema. The rollup and the user funds decide the funding:
 *
 * | Rollup | User funds  | Funding    | User funds after migration     |
 * | ------ | ----------- | ---------- | ------------------------------ |
 * | new    | none        | external   | none                           |
 * | new    | below-fees  | external   | stay in the source deployment  |
 * | new    | covers-fees | refund     | refunded to the SIPA           |
 * | same   | none        | external   | none                           |
 * | same   | covers-fees | withdrawal | withdrawn to the SIPA          |
 *
 * A portal freezes only once its rollup is no longer canonical, so on the same rollup the source portal stays live.
 */
const CASES = [
  { rollup: 'new', schema: 'current', userFunds: 'none', accountIndex: 1 },
  { rollup: 'new', schema: 'current', userFunds: 'below-fees', accountIndex: 2 },
  { rollup: 'new', schema: 'current', userFunds: 'covers-fees', accountIndex: 3 },
  { rollup: 'new', schema: 'v2', userFunds: 'none', accountIndex: 4 },
  { rollup: 'new', schema: 'v2', userFunds: 'below-fees', accountIndex: 5 },
  { rollup: 'new', schema: 'v2', userFunds: 'covers-fees', accountIndex: 6 },
  { rollup: 'same', schema: 'v2', userFunds: 'none', accountIndex: 8 },
  { rollup: 'same', schema: 'v2', userFunds: 'covers-fees', accountIndex: 9 },
] as const satisfies readonly MigrationScenario[];

/**
 * The same migrations of a tag-only account, with no funds at all, by a record update: the account's passkey signs one
 * zero-fee user operation that writes the record and notifies L2. Nothing pays the relayer.
 *
 * | Rollup | Schema  | The record update                                                   |
 * | ------ | ------- | ------------------------------------------------------------------- |
 * | new    | current | overwrites the existing record                                      |
 * | new    | v2      | writes the record into the new registry of a new schema             |
 * | same   | v2      | changes the schema, and keeps the L2 address and the rollup version |
 */
const RECORD_CASES = [
  { rollup: 'new', schema: 'current', accountIndex: 10 },
  { rollup: 'new', schema: 'v2', accountIndex: 11 },
  { rollup: 'same', schema: 'v2', accountIndex: 12 },
] as const satisfies readonly Pick<MigrationScenario, 'rollup' | 'schema' | 'accountIndex'>[];

/**
 * Registers the suite for the cases that `include` keeps. Each shard file calls this with its own harness, so CI runs
 * the shards in parallel. `withRollback` adds the underfunded rollback case. `withRecordFailures` adds a record update
 * whose account call fails and one that is broadcast again.
 */
export function describeMetadataMigration(
  name: string,
  include: (scenario: Pick<MigrationScenario, 'rollup' | 'schema'>) => boolean,
  { withRollback = false, withRecordFailures = false }: { withRollback?: boolean; withRecordFailures?: boolean } = {},
): void {
  describe(name, () => {
    let harness: MetadataMigrationHarness;
    jest.setTimeout(TIMEOUT);

    beforeAll(async () => {
      harness = await MetadataMigrationHarness.create();
    }, TIMEOUT);

    afterAll(async () => {
      await harness?.teardown();
    });

    if (withRollback) {
      it(
        'rolls back an underfunded metadata sweep and lets the owner recover the funds',
        async () => {
          const { setup, publicClient, chainId, sipaFactory } = harness;
          const fixture = await harness.prepareMigration({
            rollup: 'new',
            schema: 'current',
            userFunds: 'none',
            accountIndex: 7,
          });
          const {
            bootstrap,
            source,
            owner,
            sourceRegistry,
            destinationRegistry,
            sourceRecord,
            sipa,
            deployArgs,
            sweepArgs,
            metadataOperationId,
            recipient,
            sharedSecretSalt,
          } = fixture;
          const { wallet } = setup.context;
          const { l1Client } = setup.context.deployL1ContractsValues;
          const sweep = [sweepArgs.token, sweepArgs.relayer, sweepArgs.intentData, sweepArgs.proofs] as const;

          // The sweep fee is the whole balance, so the sweep reverts after the metadata write and the name notification.
          await waitForL1(l1Client, await source.token.write.transfer([sipa, METADATA_UPDATE_SWEEP_FEE]));
          await waitForL1(
            l1Client,
            await l1Client.sendTransaction({ to: sipaFactory, data: encodeDeploySIPA(deployArgs) }),
          );
          await expect(
            publicClient.simulateContract({
              account: l1Client.account,
              address: sipa,
              abi: SWEEP_ABI,
              functionName: 'sweep',
              args: sweep,
            }),
          ).rejects.toThrow(/SIPA__SweepBelowCharges/);

          logger.info('Sending the underfunded sweep on L1');
          const gas = 5_000_000n;
          const sweepReceipt = await publicClient.waitForTransactionReceipt({
            hash: await l1Client.writeContract({
              address: sipa,
              abi: SWEEP_ABI,
              functionName: 'sweep',
              args: sweep,
              gas,
            }),
          });
          expect(sweepReceipt.status).toBe('reverted');
          expect(sweepReceipt.gasUsed).toBeLessThan(gas);

          const expectNoMigration = async () => {
            expect(await source.token.read.balanceOf([sipa])).toBe(METADATA_UPDATE_SWEEP_FEE);
            expect(await publicClient.readContract({ address: sipa, abi: SIPAAbi, functionName: 'swept' })).toBe(false);
            expect(destinationRegistry).toBe(sourceRegistry);
            expect(await getUserRecord(publicClient, sourceRegistry, owner)).toEqual(sourceRecord);
            expect(await harness.nameNotifications(fixture)).toHaveLength(0);
            expect(await harness.depositEvents(fixture)).toHaveLength(0);
          };
          await expectNoMigration();

          const relayer = await harness.startRelayer(fixture);
          try {
            logger.info('Broadcasting the underfunded migration');
            const { receipt } = await new BatchCall(wallet, harness.migrationCalls(fixture)).send({ from: recipient });
            // The relayer keeps a reverting operation pending with a growing backoff, until its max pending age.
            await retryUntil(
              async () => {
                relayer.assertHealthy();
                const row = await relayer.store.getPendingL1Operation(metadataOperationId);
                return row?.status === 'pending' && row.lastReason === 'simulation_reverted' ? true : undefined;
              },
              'Metadata operation simulation reverted',
              180,
              1,
            );
            // Each relayer reads broadcasts from the proven tip, so this keeps the broadcast from the next case's relayer.
            await setup.waitForReceiptProven(receipt);
          } finally {
            await relayer.stop();
          }
          await expectNoMigration();

          logger.info('Recovering the SIPA funds with the owner signature');
          const target = privateKeyToAccount(generatePrivateKey()).address;
          const nonce = bytesToHex(Fr.random().toBuffer());
          const digest = sipaERC20RecoveryDigest(sipa, chainId, target, source.token.address, nonce);
          const signature = await bootstrap.sign({
            hash: oxideAccountPersonalSignDigest({ chainId, account: owner, digest }),
          });
          await waitForL1(
            l1Client,
            await l1Client.sendTransaction({
              to: sipa,
              data: encodeSipaRecoverERC20({
                sharedSecretSalt: sharedSecretSalt.toString() as Hex,
                account: owner,
                signature,
                target,
                token: source.token.address,
                nonce,
              }),
            }),
          );
          expect(await source.token.read.balanceOf([target])).toBe(METADATA_UPDATE_SWEEP_FEE);
          expect(await source.token.read.balanceOf([sipa])).toBe(0n);
          const recovered = await getContract({
            address: sipa,
            abi: SIPAAbi,
            client: publicClient,
          }).getEvents.Recovered({ token: source.token.address, target }, { fromBlock: 0n });
          expect(recovered).toHaveLength(1);
          expect(recovered[0].args.amount).toBe(METADATA_UPDATE_SWEEP_FEE);
          expect(await getUserRecord(publicClient, sourceRegistry, owner)).toEqual(sourceRecord);
        },
        TIMEOUT,
      );
    }

    it.each(CASES.filter(include))('migrates $schema on the $rollup rollup / user funds $userFunds', async scenario => {
      const { rollup, schema, userFunds, accountIndex } = scenario;
      const { setup, publicClient, rollupVersion, nameRegistry, notification } = harness;
      const fixture = await harness.prepareMigration(scenario);
      const {
        sourceRecipient,
        recipient,
        funding,
        userFundsAmount,
        externalFundingAmount,
        source,
        destination,
        owner,
        sourceRegistry,
        nameHash,
        sourceRecord,
        destinationRegistry,
        namePortal,
        controller,
        record,
        tag,
        metadata,
        sharedSecretSalt,
        sipa,
        intentHash,
        metadataOperationId,
      } = fixture;
      const { accounts, wallet } = setup.context;
      const { l1Client } = setup.context.deployL1ContractsValues;
      const sourceTip = funding === 'external' ? 0n : SOURCE_TIP;
      const calls = harness.migrationCalls(fixture);
      let refundOperationId: Hex | undefined;
      const balanceBefore = await source.token.read.balanceOf([DOMAIN_OWNER.address]);
      const relayerBalanceBefore = await source.token.read.balanceOf([RELAYER_ADDRESS]);
      expect(await source.token.read.balanceOf([sipa])).toBe(0n);

      if (userFunds !== 'none') {
        await harness.depositOnSource(fixture);
      }
      expect(await source.getPrivateBalance(sourceRecipient)).toBe(userFundsAmount);
      expect(await source.getPortalBalance()).toBe(userFundsAmount);
      if (rollup === 'new') {
        await harness.freezeAfterRollupChange(source);
      }

      if (funding === 'refund') {
        const refundOperation = await harness.buildRefundOperation(fixture);
        calls.unshift(broadcastL1Operation(harness.broadcaster, refundOperation));
        refundOperationId = computeL1OperationId(refundOperation);
        expect(await source.token.read.balanceOf([sipa])).toBe(0n);
      } else if (funding === 'external') {
        await waitForL1(l1Client, await source.token.write.transfer([sipa, externalFundingAmount]));
      }

      const forgedSalt = Fr.random();
      const forgedIntentHash = bytesToHex(Fr.random().toBuffer());
      const relayer = await harness.startRelayer(fixture);
      try {
        logger.info('Sending forged SIPA notifications to the recipient');
        await harness.sendForgedNotifications(fixture, forgedSalt, forgedIntentHash);
        logger.info('Broadcasting migration intent');
        const withdrawal = funding === 'withdrawal' ? await harness.sendWithdrawalMigration(fixture, calls) : undefined;
        const { receipt } = withdrawal ?? (await new BatchCall(wallet, calls).send({ from: recipient }));
        if (withdrawal) {
          const [sourceStore] = relayer.historicalStores;
          const { operationId } = withdrawal;
          // The source deployment's worker holds the withdrawal until the initiation is proven and its message is in
          // the Outbox.
          const discovered = await waitForOperation(relayer, operationId, 'Withdrawal operation', sourceStore);
          expect(discovered.status).toBe('waiting');
          await setup.waitForReceiptProven(receipt);
          const operation = await waitForOperationStatus(
            relayer,
            operationId,
            'Withdrawal operation',
            'executed',
            sourceStore,
          );
          expect(operation.l2TxHash).toBe(receipt.txHash.toString());
          expect(await source.getPortalBalance()).toBe(0n);
          expect(await source.getPrivateBalance(sourceRecipient)).toBe(0n);
        }
        // The metadata operation waits for the refund to fund the SIPA, so a dropped refund fails here first.
        if (refundOperationId) {
          const operation = await waitForOperationStatus(relayer, refundOperationId, 'Refund operation', 'executed');
          expect(operation.l2TxHash).toBe(receipt.txHash.toString());
          expect(await source.getPortalBalance()).toBe(0n);
        }
        const migrationOperation = await waitForOperationStatus(
          relayer,
          metadataOperationId,
          'Metadata operation',
          'executed',
        );
        expect(migrationOperation.l2TxHash).toBe(receipt.txHash.toString());
        // The relayer read the SIPA balance and never simulated the sweep before the SIPA was funded.
        expect(migrationOperation.lastBalanceCheckAt).toBeDefined();
        expect(migrationOperation.attempts).toBe(0);
        if (withdrawal) {
          // Both workers read the same L2 tx, and each keeps only the operation of its own broadcaster.
          expect(await relayer.store.getPendingL1Operation(withdrawal.operationId)).toBeUndefined();
          expect(await relayer.historicalStores[0].getPendingL1Operation(metadataOperationId)).toBeUndefined();
        }
        const deposits = await harness.depositEvents(fixture);
        expect(deposits).toHaveLength(1);
        const [deposit] = deposits;
        logger.info('Migration executed on L1');
        const amount = AMOUNT - sourceTip - METADATA_UPDATE_SWEEP_FEE;
        expect(deposit.args.amount).toBe(amount);
        expect(await getUserRecord(publicClient, destinationRegistry, owner)).toEqual(record);
        if (schema === 'v2') {
          expect(await getUserRecord(publicClient, sourceRegistry, owner)).toEqual(sourceRecord);
        } else {
          expect(destinationRegistry).toBe(sourceRegistry);
        }
        expect(await readNameOf(publicClient, nameRegistry, owner)).toBe(nameHash);
        expect(await readUserAddress(publicClient, nameRegistry, nameHash)).toBe(owner);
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
        }
        expect(await source.token.read.balanceOf([sipa])).toBe(0n);
        expect(await source.token.read.balanceOf([DOMAIN_OWNER.address])).toBe(
          balanceBefore - userFundsAmount - externalFundingAmount,
        );
        expect(await source.token.read.balanceOf([RELAYER_ADDRESS])).toBe(
          relayerBalanceBefore + METADATA_UPDATE_SWEEP_FEE + sourceTip,
        );
        expect(await destination.getPortalBalance()).toBe(amount);
        const transfers = await source.token.getEvents.Transfer({ to: sipa }, { fromBlock: 0n });
        expect(transfers).toHaveLength(1);
        expect(transfers[0].args.from?.toLowerCase()).toBe(
          (funding === 'external'
            ? DOMAIN_OWNER.address
            : source.plainWithdrawalExecutor.address.toString()
          ).toLowerCase(),
        );
        expect(transfers[0].args.value).toBe(AMOUNT - sourceTip);
        if (funding === 'external') {
          expect(await source.getPortalBalance()).toBe(userFundsAmount);
          expect(await source.getPrivateBalance(sourceRecipient)).toBe(userFundsAmount);
        }
        const notifications = await harness.nameNotifications(fixture);
        expect(notifications).toHaveLength(1);
        const notified = notifications[0];
        expect(notified.transactionHash).toBe(deposit.transactionHash);
        expect(notified.args.nameHash).toBe(nameHash);
        expect(notified.args.l2Recipient).toBe(notification.address.toString());
        expect(notified.args.rollupVersion).toBe(rollupVersion);
        await setup.makeInboxMessageConsumable(Fr.fromString(deposit.args.key!), Fr.fromString(notified.args.key!));
        const contentHash = nameNotificationContentHash(fixture.bootstrap.address, nameHash);
        const consume = () =>
          notification.methods.consume(contentHash, EthAddress.fromString(namePortal), notified.args.index!);
        logger.info('Consuming the name notification');
        await consume().send({ from: recipient });
        await expect(consume().simulate({ from: recipient })).rejects.toThrow(/L1-to-L2 message is already nullified/);
        logger.info('Finding the destination deposit from the SIPA notification');
        const events = await fetchSipaEvents(wallet, destination.contract.address, recipient);
        expect(events).toHaveLength(3);
        const notifiedSipas = await Promise.all(events.map(event => harness.notifiedSweeps(fixture, event)));
        // The forged notifications name SIPAs that nobody swept.
        const found = notifiedSipas.filter(({ sweeps }) => sweeps.length > 0);
        expect(found).toHaveLength(1);
        const [{ event, sipa: notifiedSipa, sweeps }] = found;
        expect(notifiedSipa).toBe(sipa);
        expect(sweeps).toHaveLength(1);
        const [sweep] = sweeps;
        expect(sweep.index).toBe(deposit.args.index);
        expect(sweep.amount).toBe(amount);
        expect(event.sharedSecretSalt.equals(sharedSecretSalt)).toBe(true);
        expect(event.intentHash).toBe(intentHash);
        expect(event.resweepable).toBe(false);
        await expect(destination.storeDeposit(recipient, amount, forgedSalt, deposit.args.index!)).rejects.toThrow(
          /No L1 to L2 message found/,
        );
        await destination.storeDeposit(recipient, sweep.amount, event.sharedSecretSalt, sweep.index);
        logger.info('Spending the destination deposit');
        await destination.transfer(recipient, accounts[0], 1n);
        expect(await destination.getPrivateBalance(recipient)).toBe(amount - 1n);
        expect(await destination.getPrivateBalance(accounts[0])).toBe(1n);
        relayer.assertHealthy();
        // Each relayer reads broadcasts from the proven tip, so this keeps the broadcast from the next case's relayer.
        await setup.waitForReceiptProven(receipt);
      } finally {
        await relayer.stop();
      }

      await expectDestinationResolves(harness, fixture, accountIndex);
    });

    it.each(RECORD_CASES.filter(include))(
      'rewrites the $schema record on the $rollup rollup with one zero-fee user operation, from no funds',
      async scenario => {
        const { setup, publicClient } = harness;
        const fixture = await harness.prepareRecordMigration(scenario);
        await expectNoFunds(harness, fixture);
        const relayerBalanceBefore = await fixture.source.token.read.balanceOf([RELAYER_ADDRESS]);
        const relayer = await harness.startRelayer(fixture, { allowUnprofitable: true });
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
          expect(await fixture.source.token.getEvents.Transfer({ to: fixture.owner }, { fromBlock: 0n })).toHaveLength(
            0,
          );
          expect(
            await fixture.source.token.getEvents.Transfer({ from: fixture.owner }, { fromBlock: 0n }),
          ).toHaveLength(0);
          relayer.assertHealthy();
          // Each relayer reads broadcasts from the proven tip, so this keeps the broadcast from the next case's relayer.
          await setup.waitForReceiptProven(receipt);
        } finally {
          await relayer.stop();
        }
        await expectDestinationResolves(harness, fixture, scenario.accountIndex);
      },
    );

    if (withRecordFailures) {
      it(
        'reports a record update whose account call fails, and the account recovers with a new signature',
        async () => {
          const { setup, publicClient, rollupVersion, notification } = harness;
          const fixture = await harness.prepareRecordMigration({ rollup: 'new', schema: 'current', accountIndex: 13 });
          const { owner, sourceRegistry, sourceRecord, recipient, namePortal, nameHash, bootstrap, destination } =
            fixture;
          const relayer = await harness.startRelayer(fixture, { allowUnprofitable: true });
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
            expect(await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, owner)).toBe(
              failing.userOp.nonce + 1n,
            );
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
          const fixture = await harness.prepareRecordMigration({ rollup: 'new', schema: 'current', accountIndex: 14 });
          const update = await harness.recordUpdate(fixture);
          const operation = await harness.recordUpdateOperation(fixture, update);
          const operationId = computeL1OperationId(operation);
          const fromBlock = await publicClient.getBlockNumber();
          // No relayer runs. A relayer starts from the proven tip, so no relayer reads this broadcast.
          const { receipt: missed } = await harness.broadcastRecordUpdate(fixture, operation);
          await setup.waitForReceiptProven(missed);
          const relayer = await harness.startRelayer(fixture, { allowUnprofitable: true });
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
    }
  });
}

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
 * Checks what the SIPA case checks for the record, after a record update: the record, its state hash, the name, and
 * one name notification that L2 consumes. Also checks the user operation: it used the nonce and cost nothing.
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
