import { BatchCall } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  METADATA_UPDATE_SWEEP_FEE,
  SIPAAbi,
  encodeDeploySIPA,
  getUserRecord,
  oxideAccountPersonalSignDigest,
  readMetadataStateHash,
  readNameOf,
  readUserAddress,
  resolveWithProof,
} from '@oxide/l1-contracts';
import { MetadataV2RegistryAbi } from '@oxide/l1-contracts/abis/MetadataV2Registry.js';
import { encodeSipaRecoverERC20, sipaERC20RecoveryDigest } from '@oxide/l1-contracts/sipa_recovery.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { fetchSipaEvents, findNotifiedSipaSweeps } from '@oxide/oxide-client/sipa_events.js';
import { computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { generateResolutionProof } from '@oxide/resolver-proof';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  type Hex,
  bytesToHex,
  decodeAbiParameters,
  encodeAbiParameters,
  getContract,
  keccak256,
  parseAbiParameters,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { waitForL1 } from './test_utils/l1.js';
import {
  AMOUNT,
  DOMAIN_OWNER,
  FPC_CUT,
  MetadataMigrationHarness,
  type MigrationScenario,
  REFUND_TIP,
  RELAYER_ADDRESS,
  SWEEP_ABI,
  nameNotificationContentHash,
  waitForOperationStatus,
} from './test_utils/metadata_migration.js';
import {
  CIRCUIT_RESOLVER_PRIVATE_KEY,
  RESOLVER_OPERATOR_PUBLIC_KEY,
  USER_PUBLIC_KEY,
} from './test_utils/name_resolution.js';

const TIMEOUT = 600_000;
const logger = getLogger();

const CASES = [
  {
    schema: 'current',
    funding: 'external',
    sourceDeposit: false,
    accountIndex: 1,
    checkResolverResponse: false,
    forgeNotifications: true,
  },
  {
    schema: 'current',
    funding: 'external',
    sourceDeposit: true,
    accountIndex: 2,
    checkResolverResponse: false,
    forgeNotifications: false,
  },
  {
    schema: 'current',
    funding: 'refund',
    sourceDeposit: true,
    accountIndex: 3,
    checkResolverResponse: false,
    forgeNotifications: false,
  },
  {
    schema: 'v2',
    funding: 'external',
    sourceDeposit: false,
    accountIndex: 4,
    checkResolverResponse: false,
    forgeNotifications: false,
  },
  {
    schema: 'v2',
    funding: 'external',
    sourceDeposit: true,
    accountIndex: 5,
    checkResolverResponse: false,
    forgeNotifications: false,
  },
  {
    schema: 'v2',
    funding: 'refund',
    sourceDeposit: true,
    accountIndex: 6,
    checkResolverResponse: true,
    forgeNotifications: false,
  },
] as const satisfies readonly MigrationScenario[];

describe('e2e_update_metadata_sipa', () => {
  let harness: MetadataMigrationHarness;
  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    harness = await MetadataMigrationHarness.create();
  }, TIMEOUT);

  afterAll(async () => {
    await harness?.teardown();
  });

  it(
    'rolls back an underfunded metadata sweep and lets the owner recover the funds',
    async () => {
      const { setup, publicClient, chainId, sipaFactory } = harness;
      const fixture = await harness.prepareMigration({
        schema: 'current',
        funding: 'external',
        sourceDeposit: false,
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
      ).rejects.toThrow(/SIPA__SweepBelowDepositFee/);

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

      const relayer = await harness.startRelayer(fixture, 'migration-underfunded');
      try {
        logger.info('Broadcasting the underfunded migration');
        const { receipt } = await new BatchCall(wallet, harness.migrationCalls(fixture)).send({ from: recipient });
        const dropped = await waitForOperationStatus(relayer, metadataOperationId, 'Metadata operation', 'dropped');
        expect(dropped.lastReason).toBe('simulation_reverted');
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
      const recovered = await getContract({ address: sipa, abi: SIPAAbi, client: publicClient }).getEvents.Recovered(
        { token: source.token.address, target },
        { fromBlock: 0n },
      );
      expect(recovered).toHaveLength(1);
      expect(recovered[0].args.amount).toBe(METADATA_UPDATE_SWEEP_FEE);
      expect(await getUserRecord(publicClient, sourceRegistry, owner)).toEqual(sourceRecord);
    },
    TIMEOUT,
  );

  it.each(CASES)('migrates $schema / $funding / source deposit=$sourceDeposit', async scenario => {
    const { schema, funding, sourceDeposit, accountIndex } = scenario;
    const { setup, publicClient, rollupVersion, nameRegistry, sipaFactory, notification } = harness;
    const fixture = await harness.prepareMigration(scenario);
    const {
      sourceRecipient,
      recipient,
      sourceDepositAmount,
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
      implementations,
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
    const refundTip = funding === 'refund' ? REFUND_TIP : 0n;
    const calls = harness.migrationCalls(fixture);
    let refundOperationId: Hex | undefined;
    const balanceBefore = await source.token.read.balanceOf([DOMAIN_OWNER.address]);
    const relayerBalanceBefore = await source.token.read.balanceOf([RELAYER_ADDRESS]);
    expect(await source.token.read.balanceOf([sipa])).toBe(0n);

    if (sourceDeposit) {
      await harness.depositOnSource(fixture);
    }
    expect(await source.getPrivateBalance(sourceRecipient)).toBe(sourceDepositAmount);
    expect(await source.getPortalBalance()).toBe(sourceDepositAmount);
    await harness.freezeAsNonOwner(source);

    if (funding === 'refund') {
      const refundOperation = await harness.buildRefundOperation(fixture);
      calls.unshift(broadcastL1Operation(harness.broadcaster, refundOperation));
      refundOperationId = computeL1OperationId(refundOperation);
      expect(await source.token.read.balanceOf([sipa])).toBe(0n);
    } else {
      await waitForL1(l1Client, await source.token.write.transfer([sipa, externalFundingAmount]));
    }

    const forgedSalt = Fr.random();
    const forgedIntentHash = bytesToHex(Fr.random().toBuffer());
    const relayer = await harness.startRelayer(fixture, `migration-${accountIndex}`);
    try {
      if (scenario.forgeNotifications) {
        logger.info('Sending forged SIPA notifications to the recipient');
        await harness.sendForgedNotifications(fixture, forgedSalt, forgedIntentHash);
      }
      logger.info('Broadcasting migration intent');
      const { receipt } = await new BatchCall(wallet, calls).send({ from: recipient });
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
      const deposits = await harness.depositEvents(fixture);
      expect(deposits).toHaveLength(1);
      const [deposit] = deposits;
      logger.info('Migration settled on L1');
      const amount = AMOUNT - refundTip - METADATA_UPDATE_SWEEP_FEE - FPC_CUT;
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
        balanceBefore - sourceDepositAmount - externalFundingAmount,
      );
      expect(await source.token.read.balanceOf([RELAYER_ADDRESS])).toBe(
        relayerBalanceBefore + METADATA_UPDATE_SWEEP_FEE + refundTip,
      );
      expect(await destination.getPortalBalance()).toBe(amount);
      expect(await source.token.read.balanceOf([destination.fpcFunderAddress.toString()])).toBe(FPC_CUT);
      const transfers = await source.token.getEvents.Transfer({ to: sipa }, { fromBlock: 0n });
      expect(transfers).toHaveLength(1);
      expect(transfers[0].args.from?.toLowerCase()).toBe(
        (funding === 'refund' ? source.plainWithdrawalExecutorAddress.toString() : DOMAIN_OWNER.address).toLowerCase(),
      );
      expect(transfers[0].args.value).toBe(AMOUNT - refundTip);
      if (funding === 'external') {
        expect(await source.getPortalBalance()).toBe(sourceDepositAmount);
        expect(await source.getPrivateBalance(sourceRecipient)).toBe(sourceDepositAmount);
      }
      const notifications = await harness.nameNotifications(fixture);
      expect(notifications).toHaveLength(1);
      const notified = notifications[0];
      expect(notified.transactionHash).toBe(deposit.transactionHash);
      expect(notified.args.nameHash).toBe(nameHash);
      expect(notified.args.l2Recipient).toBe(notification.address.toString());
      expect(notified.args.rollupVersion).toBe(rollupVersion);
      await setup.makeInboxMessageConsumable(Fr.fromString(deposit.args.key!), Fr.fromString(notified.args.key!));
      const contentHash = nameNotificationContentHash(owner, nameHash);
      const consume = () =>
        notification.methods.consume(contentHash, EthAddress.fromString(namePortal), notified.args.index!);
      logger.info('Consuming the name notification');
      await consume().send({ from: recipient });
      await expect(consume().simulate({ from: recipient })).rejects.toThrow(/L1-to-L2 message is already nullified/);
      logger.info('Finding the destination deposit from the SIPA notification');
      const events = await fetchSipaEvents(wallet, destination.contract.address, recipient);
      const sweeps = await findNotifiedSipaSweeps(publicClient, events, {
        sipaFactory,
        implementation: implementations.updateMetadataSIPAImplementation,
        owner,
        rollupVersion,
      });
      expect(events).toHaveLength(scenario.forgeNotifications ? 3 : 1);
      expect(sweeps).toHaveLength(1);
      const [sweep] = sweeps;
      expect(sweep.sipa).toBe(sipa);
      expect(sweep.index).toBe(deposit.args.index);
      expect(sweep.amount).toBe(amount);
      expect(sweep.event.sharedSecretSalt.equals(sharedSecretSalt)).toBe(true);
      expect(sweep.event.intentHash).toBe(intentHash);
      expect(sweep.event.resweepable).toBe(false);
      if (scenario.forgeNotifications) {
        await expect(destination.storeDeposit(recipient, amount, forgedSalt, deposit.args.index!)).rejects.toThrow(
          /No L1 to L2 message found/,
        );
      }
      await destination.storeDeposit(recipient, sweep.amount, sweep.event.sharedSecretSalt, sweep.index);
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

    if (!scenario.checkResolverResponse) {
      return;
    }
    logger.info('Generating and verifying the destination resolver response');
    const resolver = await harness.deployDestinationResolver();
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
      encodeAbiParameters(parseAbiParameters('bytes32'), [nameHash]),
    );
    expect(decodeAbiParameters(parseAbiParameters('address'), resolved)[0]).toBe(predicted);
  });
});
