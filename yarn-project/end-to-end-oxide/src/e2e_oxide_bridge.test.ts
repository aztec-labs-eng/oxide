import type { InitialAccountData } from '@aztec/accounts/testing';
import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { BatchCall, waitForProven } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { computeAppNullifierHidingKey } from '@aztec/aztec.js/keys';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { AnvilTestWatcher, CheatCodes } from '@aztec/aztec/testing';
import { DomainSeparator } from '@aztec/constants';
import { RollupContract } from '@aztec/ethereum/contracts';
import type { DeployAztecL1ContractsReturnType } from '@aztec/ethereum/deploy-aztec-l1-contracts';
import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { retryUntil } from '@aztec/foundation/retry';
import {
  MockPredicateAbi,
  MockPredicateBytecode,
  MockVerifierAbi,
  MockVerifierBytecode,
  TEEPortalAbi,
  TEEPortalBytecode,
  TestERC20Abi,
  TestERC20Bytecode,
} from '../artifacts/l1_artifacts.js';
import { AssertedTokenContractContract } from '../artifacts/AssertedTokenContract.js';
import { computeL2ToL1MessageHash, computeSecretHash, siloNullifier } from '@aztec/stdlib/hash';
import { computeL2ToL1MembershipWitness } from '@aztec/stdlib/messaging';
import type { NullifierMembershipWitness } from '@aztec/stdlib/trees';
import { type BlockHeader, ExecutionPayload, type TxHash, type TxReceipt } from '@aztec/stdlib/tx';

import { jest } from '@jest/globals';
import { type Abi, type Hex, getContract, parseEventLogs } from 'viem';

import { getLogger, setup } from '@aztec/end-to-end/fixtures/utils.js';
import * as archive from '@oxide/oxide-client/archive_resolution.js';
import { buildSeedCapsule } from '@oxide/oxide-client/capsules.js';
import * as ops from '@oxide/oxide-client/operations.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';
import { computeStealthRecipientHash, getWithdrawContentHash } from '@oxide/tee/oxide/content_hash.js';
import { produceAncestorEffectsHints } from '@oxide/tee/produce_ancestor_effects_hints.js';
import { type BridgeContext, type SignTokenOperationOutput, TeeSigner, type TokenOperation } from '@oxide/tee/signer.js';
import { type SpendMetadata, buildTokenOperation, collectTokenEffects } from '@oxide/tee/token_operations_collector.js';
import type { TestWallet } from '@aztec/end-to-end/test-wallet/test_wallet.js';

const TIMEOUT = 600_000;

// Caps are disabled here; the numbers just need to stay >= the deposit amount.
const RATE = 0n;
const GLOBAL_LIMIT = 10n ** 27n;
const TX_LIMIT = 10n ** 27n;

const DEPOSIT_AMOUNT = 1_000n;

describe('e2e_oxide_bridge', () => {
  let contract: AssertedTokenContractContract;
  let wallet: TestWallet;
  let aztecNode: AztecNode;
  let accounts: AztecAddress[];
  let initialFundedAccounts: InitialAccountData[];
  let deployL1ContractsValues: DeployAztecL1ContractsReturnType;
  let cheatCodes: CheatCodes;
  let watcher: AnvilTestWatcher;
  let teardown: () => Promise<void>;
  const logger = getLogger();

  async function buildSpendMetadataFor(owner: AztecAddress, creationTxHash: TxHash): Promise<SpendMetadata> {
    const entry = initialFundedAccounts.find(a => a.address.equals(owner));
    if (!entry) {
      throw new Error(`No initialFundedAccounts entry for owner ${owner}`);
    }
    return buildSpendMetadata({
      secret: entry.secret,
      salt: entry.salt,
      signingKey: entry.signingKey,
      creationTxHash,
    });
  }

  jest.setTimeout(TIMEOUT);

  function createTeeSigner(bridgeContext: BridgeContext) {
    return TeeSigner.random(bridgeContext);
  }

  beforeAll(async () => {
    ({ teardown, wallet, accounts, initialFundedAccounts, aztecNode, deployL1ContractsValues, cheatCodes, watcher } =
      await setup(2, { startProverNode: true }));
    // The anvil test watcher auto-marks blocks as proven on the rollup contract, which advances
    // the proven tip but does NOT submit a real epoch proof. Since the outbox root is only written
    // when an actual epoch proof lands, we disable the watcher's fake proving so the real prover
    // node (enabled by startProverNode) drives the outbox updates.
    watcher.setIsMarkingAsProven(false);
    // Establish a clean baseline: advance past the current epoch and mark everything built so far
    // (account deployment etc.) as proven via cheat code. This prevents the real prover from trying
    // to re-prove pre-test blocks whose txs may have been evicted from the main node's mempool,
    // and confines real proving to epochs that contain the test's own withdraw block.
    await cheatCodes.rollup.advanceToNextEpoch();
    await cheatCodes.rollup.markAsProven();
  }, TIMEOUT);

  afterAll(() => teardown());

  async function claim(
    signer: TeeSigner,
    amount: bigint,
    owner: AztecAddress,
    sharedSecret: Fr,
    messageLeafIndex: bigint,
    messageKey: Fr,
  ): Promise<TxReceipt> {
    logger.info(`Claiming ${amount} for ${owner} with messageLeafIndex=${messageLeafIndex}`);
    const { receipt } = await ops.deposit(
      { wallet, node: aztecNode, signer, contract },
      owner,
      amount,
      sharedSecret,
      messageLeafIndex,
      messageKey,
    );
    return receipt;
  }

  async function withdraw(
    signer: TeeSigner,
    from: AztecAddress,
    l1Recipient: EthAddress,
    amount: bigint,
  ): Promise<{ receipt: TxReceipt; operation: TokenOperation; initiation: SignTokenOperationOutput }> {
    logger.info(`Withdrawing ${amount} from ${from} to L1 ${l1Recipient}`);
    const { receipt, tokenOperation, signOutput } = await ops.withdraw(
      { wallet, node: aztecNode, signer, contract },
      from,
      l1Recipient,
      amount,
      nullified => buildSpendMetadataFor(nullified.owner, nullified.creationTxHash),
    );
    return { receipt, operation: tokenOperation, initiation: signOutput };
  }

  async function prepareFrozenNotesWithdrawal(
    from: AztecAddress,
    l1Recipient: EthAddress,
    amount: bigint,
    anchorBlockHeader: BlockHeader,
  ): Promise<{ operation: TokenOperation; lowNullifierMembershipWitnesses: NullifierMembershipWitness[] }> {
    const randomnessSeedCapsule = buildSeedCapsule(contract.address);
    const resetCall = contract.methods.reset_note_index();

    logger.info(`Preparing frozen-notes withdrawal spend of ${amount} from ${from} to L1 ${l1Recipient}`);
    const withdrawSimCall = contract.methods
      .withdraw(from, l1Recipient, amount)
      .with({ capsules: [randomnessSeedCapsule] });
    const [, simulation] = await new BatchCall(wallet, [resetCall, withdrawSimCall]).simulate({ from });

    const collected = collectTokenEffects(contract.address, simulation.offchainEffects);
    const spendMetadata = await Promise.all(
      collected.nullifiedNotes.map(nullified => buildSpendMetadataFor(nullified.owner, nullified.creationTxHash)),
    );
    const sourceNullifiers = await Promise.all(
      collected.nullifiedNotes.map(async (note, i) => {
        const metadata = spendMetadata[i]!;
        const appNullifierHidingKey = await computeAppNullifierHidingKey(
          metadata.masterNullifierSecretKey,
          contract.address,
        );
        const innerNullifier = await poseidon2HashWithSeparator(
          [note.provenNoteHash, appNullifierHidingKey],
          DomainSeparator.NOTE_NULLIFIER,
        );
        return await siloNullifier(contract.address, innerNullifier);
      }),
    );
    const anchorBlockHash = await anchorBlockHeader.hash();
    const lowNullifierMembershipWitnesses = await Promise.all(
      sourceNullifiers.map(async nullifier => {
        const witness = await aztecNode.getLowNullifierMembershipWitness(anchorBlockHash, nullifier);
        if (!witness) {
          throw new Error(`Missing low-nullifier witness for frozen note nullifier ${nullifier}`);
        }
        return witness;
      }),
    );

    const operation = await buildTokenOperation(
      aztecNode,
      anchorBlockHeader,
      { nullifiedNotes: collected.nullifiedNotes, createdNotes: [] },
      spendMetadata,
    );
    return { operation, lowNullifierMembershipWitnesses };
  }

  async function transfer(signer: TeeSigner, from: AztecAddress, to: AztecAddress, amount: bigint): Promise<TxReceipt> {
    logger.info(`Transferring ${amount} from ${from} to ${to}`);
    const { receipt } = await ops.transfer(
      { wallet, node: aztecNode, signer, contract },
      from,
      to,
      amount,
      nullified => buildSpendMetadataFor(nullified.owner, nullified.creationTxHash),
    );
    return receipt;
  }

  async function balanceOf(owner: AztecAddress): Promise<bigint> {
    return (await contract.methods.balance_of_private(owner).simulate({ from: owner })).result;
  }

  async function advanceL2Block(owner: AztecAddress): Promise<void> {
    const blockNumber = await aztecNode.getBlockNumber();
    await wallet.sendTx(ExecutionPayload.empty(), { from: owner });
    await retryUntil(async () => (await aztecNode.getBlockNumber()) > blockNumber, 'archive block', 60, 1);
  }

  function resolveArchiveForCheckpoint(rollup: RollupContract, checkpointNumber: CheckpointNumber) {
    return archive.resolveArchiveForCheckpoint(aztecNode, rollup, checkpointNumber, {
      timeoutSeconds: 60,
      intervalSeconds: 1,
    });
  }

  async function makeInboxMessageConsumable(owner: AztecAddress, messageKey: Fr) {
    // Mirror `CrossChainTestHarness.makeMessageConsumable`: first wait for the archiver
    // to index the inbox message, then push two public L2 txs so the subtree containing
    // the message is included in a block and the tree advances once more. A sentinel
    // `add_approved_signer_unchecked` is used as the no-op public tx since
    // `AssertedTokenContract` has no public mint.
    await retryUntil(() => aztecNode.isL1ToL2MessageSynced(messageKey), 'inbox message sync', 60, 1);
    const dummy = new Fr(1n);
    await contract.methods.add_approved_signer_unchecked(dummy, dummy).send({ from: owner });
    await contract.methods.add_approved_signer_unchecked(dummy, dummy).send({ from: owner });
  }

  const BridgeExitScenario = {
    NormalWithdraw: 'normal-withdraw',
    FrozenWithdraw: 'frozen-withdraw',
    FrozenNotes: 'frozen-notes',
  } as const;

  type BridgeExitScenario = (typeof BridgeExitScenario)[keyof typeof BridgeExitScenario];

  type BridgeExitCase = {
    name: string;
    scenario: BridgeExitScenario;
  };

  const bridgeExitCases: BridgeExitCase[] = [
    {
      name: 'L1 Alice deposits to L2 Alice, transfers to L2 Bob, then Bob withdraws to L1 Bob',
      scenario: BridgeExitScenario.NormalWithdraw,
    },
    {
      name: 'L1 Alice deposits to L2 Alice, transfers to L2 Bob, then Bob claims after freeze',
      scenario: BridgeExitScenario.FrozenWithdraw,
    },
    {
      name: 'L1 Alice deposits to L2 Alice, transfers to L2 Bob, then Bob withdraws frozen notes after freeze',
      scenario: BridgeExitScenario.FrozenNotes,
    },
  ];

  it.each(bridgeExitCases)(
    '$name',
    async ({ scenario }) => {
      const [alice, bob] = accounts;
      const l1Client = deployL1ContractsValues.l1Client;
      const { rollupVersion } = deployL1ContractsValues;
      const { inboxAddress, outboxAddress, registryAddress, rollupAddress } =
        deployL1ContractsValues.l1ContractAddresses;
      const l1ChainId = BigInt(l1Client.chain.id);
      // Anvil's default account funds the L1 deposit. Bob's L1 payout goes to a distinct
      // address so the end-state ERC20 balance check attributes the withdraw to Bob.
      const bobL1Recipient = EthAddress.fromString('0x' + '0'.repeat(39) + '2');

      logger.info('Deploying L1 contracts (TestERC20, MockPredicate, TEEPortal)');
      const { address: tokenAddress } = await deployL1Contract(l1Client, TestERC20Abi, TestERC20Bytecode, [
        'Test',
        'TST',
        l1Client.account.address,
      ]);
      const { address: predicateAddress } = await deployL1Contract(l1Client, MockPredicateAbi, MockPredicateBytecode, [
        true,
      ]);
      const { address: forcedExitVerifierAddress } = await deployL1Contract(
        l1Client,
        MockVerifierAbi,
        MockVerifierBytecode,
      );
      const { address: portalAddress } = await deployL1Contract(l1Client, TEEPortalAbi, TEEPortalBytecode, [
        l1Client.account.address,
        predicateAddress.toString(),
        tokenAddress.toString(),
        inboxAddress.toString(),
        outboxAddress.toString(),
        rollupAddress.toString(),
        registryAddress.toString(),
        forcedExitVerifierAddress.toString(),
        BigInt(rollupVersion),
        RATE,
        GLOBAL_LIMIT,
        TX_LIMIT,
      ]);
      logger.info(`Deployed token=${tokenAddress} predicate=${predicateAddress} portal=${portalAddress}`);

      const portal = getContract({ address: portalAddress.toString(), abi: TEEPortalAbi, client: l1Client });
      const token = getContract({ address: tokenAddress.toString(), abi: TestERC20Abi, client: l1Client });

      logger.info('Deploying L2 AssertedTokenContract bound to the L1 portal');
      ({ contract } = await AssertedTokenContractContract.deploy(wallet, portalAddress).send({ from: alice }));
      logger.info(`AssertedTokenContract deployed at ${contract.address}`);

      logger.info('Initializing portal with the L2 token address');
      const bridgeBytes32 = contract.address.toField().toBuffer();
      await l1Client.waitForTransactionReceipt({
        hash: await portal.write.initialize([`0x${bridgeBytes32.toString('hex')}` as Hex]),
      });

      // Bound into the TEE signer at construction so deposits/exits resolve their bridge
      // identity from the signer rather than per-operation input. constantSecret is Fr.ZERO
      // for the oxide bridge (L1 emits claim messages with a pre-hashed recipient slot).
      const bridgeContext: BridgeContext = {
        l1Portal: EthAddress.fromString(portalAddress.toString()),
        l1ChainId,
        l2Bridge: contract.address,
        rollupVersion: BigInt(rollupVersion),
        constantSecret: Fr.ZERO,
        constantSecretHash: await computeSecretHash(Fr.ZERO),
      };

      const signer = await createTeeSigner(bridgeContext);

      // Register TEE on L1. This stores the binding (secp <-> grumpkin) and emits an L1 -> L2
      // message whose consumption on L2 populates `approved_signers`. The L2 map entry must
      // flow from L1 registry state, never from arbitrary public writes.
      logger.info('Registering TEE on L1 portal');
      const addTeeReceipt = await l1Client.waitForTransactionReceipt({
        hash: await portal.write.addTee([
          signer.ethAddress.toString() as Hex,
          `0x${signer.publicKey.x.toBuffer().toString('hex')}` as Hex,
          `0x${signer.publicKey.y.toBuffer().toString('hex')}` as Hex,
        ]),
      });

      const teeAddedEvent = parseEventLogs({
        abi: TEEPortalAbi as Abi,
        logs: addTeeReceipt.logs,
        eventName: 'TeeAdded',
      }).find(e => e.address.toLowerCase() === portalAddress.toString().toLowerCase());
      if (!teeAddedEvent) {
        throw new Error('Could not locate TeeAdded event in L1 receipt');
      }
      const { key: registrationMessageKeyHex, index: registrationLeafIndex } = teeAddedEvent.args as unknown as {
        tee: Hex;
        grumpkinX: Hex;
        grumpkinY: Hex;
        key: Hex;
        index: bigint;
      };
      const registrationMessageKey = Fr.fromHexString(registrationMessageKeyHex);
      logger.info(`TeeAdded emitted leafIndex=${registrationLeafIndex} key=${registrationMessageKey}`);

      logger.info('Advancing L2 so the registration message is indexed and consumable');
      await makeInboxMessageConsumable(alice, registrationMessageKey);

      logger.info('Consuming registration message on L2');
      await contract.methods
        .consume_signer_registration(
          signer.ethAddress,
          signer.publicKey.x,
          signer.publicKey.y,
          new Fr(registrationLeafIndex),
        )
        .send({ from: alice });

      logger.info('Minting underlying ERC20 and approving portal');
      await l1Client.waitForTransactionReceipt({
        hash: await token.write.mint([l1Client.account.address, DEPOSIT_AMOUNT]),
      });
      await l1Client.waitForTransactionReceipt({
        hash: await token.write.approve([portalAddress.toString(), DEPOSIT_AMOUNT]),
      });

      logger.info('Depositing on L1');
      const sharedSecret = Fr.random();
      const recipientHash = computeStealthRecipientHash(sharedSecret, alice, portalAddress, l1ChainId);
      const depositTxHash = await portal.write.deposit([
        `0x${recipientHash.toBuffer().toString('hex')}` as Hex,
        DEPOSIT_AMOUNT,
        '0x',
      ]);
      const depositReceipt = await l1Client.waitForTransactionReceipt({ hash: depositTxHash });

      // Find the Deposit event to pick up the inbox leaf index and message key.
      const depositEvent = parseEventLogs({
        abi: TEEPortalAbi as Abi,
        logs: depositReceipt.logs,
        eventName: 'Deposit',
      }).find(e => e.address.toLowerCase() === portalAddress.toString().toLowerCase());
      if (!depositEvent) {
        throw new Error('Could not locate Deposit event in L1 receipt');
      }
      const { index: messageLeafIndex, key: messageKeyHex } = depositEvent.args as unknown as {
        index: bigint;
        key: Hex;
      };
      const messageKey = Fr.fromHexString(messageKeyHex);
      logger.info(`Deposit emitted leafIndex=${messageLeafIndex} key=${messageKey}`);

      logger.info('Waiting for archiver to index the inbox message and advancing L2 by 2 blocks');
      await makeInboxMessageConsumable(alice, messageKey);

      const claimReceipt = await claim(signer, DEPOSIT_AMOUNT, alice, sharedSecret, messageLeafIndex, messageKey);
      expect(await balanceOf(alice)).toBe(DEPOSIT_AMOUNT);

      const portalBalanceAfterDeposit = (await token.read.balanceOf([portalAddress.toString()])) as bigint;
      expect(portalBalanceAfterDeposit).toBe(DEPOSIT_AMOUNT);

      // L2 Alice -> L2 Bob. Same TEE attestation flow as withdraw but with no L1 exits.
      const transferReceipt = await transfer(signer, alice, bob, DEPOSIT_AMOUNT);
      expect(await balanceOf(alice)).toBe(0n);
      expect(await balanceOf(bob)).toBe(DEPOSIT_AMOUNT);

      if (scenario === BridgeExitScenario.FrozenNotes) {
        const rollup = new RollupContract(l1Client, rollupAddress.toString());
        const transferBlock = await aztecNode.getBlock(transferReceipt.blockNumber!);
        if (!transferBlock) {
          throw new Error(`Could not fetch transfer block ${transferReceipt.blockNumber}`);
        }
        const transferEpoch = await rollup.getEpochNumberForCheckpoint(transferBlock.checkpointNumber);
        logger.info('Advancing L1 to next epoch and waiting for transfer tx to be proven');
        await cheatCodes.rollup.advanceToEpoch(EpochNumber(transferEpoch + 1));
        await waitForProven(aztecNode, transferReceipt, { provenTimeout: 500 });

        logger.info('Freezing TEEPortal before Bob sends a normal L2 withdrawal');
        await l1Client.waitForTransactionReceipt({ hash: await portal.write.freeze() });
        const freezeCheckpointNumber = CheckpointNumber.fromBigInt(
          (await portal.read.$freezeCheckpointNumber()) as bigint,
        );
        const frozenArchiveRoot = Fr.fromHexString((await portal.read.$freezeArchive()) as Hex);

        logger.info('Advancing L2 once so the frozen archive root is available for witness generation');
        await advanceL2Block(alice);

        const archive = await resolveArchiveForCheckpoint(rollup, freezeCheckpointNumber);
        if (!archive.root.equals(frozenArchiveRoot)) {
          throw new Error(`Frozen archive ${frozenArchiveRoot} does not match resolved archive ${archive.root}`);
        }

        const { operation: frozenNotesOperation, lowNullifierMembershipWitnesses } = await prepareFrozenNotesWithdrawal(
          bob,
          bobL1Recipient,
          DEPOSIT_AMOUNT,
          archive.checkpointEndBlock.header,
        );
        const archiveAnchorBlockHash = await archive.witnessReferenceBlock.hash();
        const operationAnchorBlockHash = await frozenNotesOperation.anchorBlockHeader.hash();
        const anchorBlockHashMembershipWitness = await aztecNode.getBlockHashMembershipWitness(
          archiveAnchorBlockHash,
          operationAnchorBlockHash,
        );
        if (!anchorBlockHashMembershipWitness) {
          throw new Error(`Operation anchor block ${operationAnchorBlockHash} is not in archive ${archive.root}`);
        }

        const finalization = await signer.signForcedExitFinalization({
          operation: frozenNotesOperation,
          archiveRoot: archive.root,
          amount: DEPOSIT_AMOUNT,
          recipient: bobL1Recipient,
          anchorBlockHashMembershipWitness,
          lowNullifierMembershipWitnesses,
        });

        const bobL1BalanceBefore = (await token.read.balanceOf([bobL1Recipient.toString()])) as bigint;

        logger.info('Claiming frozen notes on L1 via TEEPortal.withdrawFrozenNotes');
        await l1Client.waitForTransactionReceipt({
          hash: await portal.write.withdrawFrozenNotes([
            bobL1Recipient.toString() as Hex,
            DEPOSIT_AMOUNT,
            finalization.nullifiers.map(nullifier => `0x${nullifier.toString('hex')}` as Hex),
            '0x',
            `0x${finalization.signature.toString('hex')}` as Hex,
          ]),
        });

        const bobL1BalanceAfter = (await token.read.balanceOf([bobL1Recipient.toString()])) as bigint;
        expect(bobL1BalanceAfter - bobL1BalanceBefore).toBe(DEPOSIT_AMOUNT);

        const portalBalanceAfterWithdraw = (await token.read.balanceOf([portalAddress.toString()])) as bigint;
        expect(portalBalanceAfterWithdraw).toBe(0n);

        logger.info(
          `Bridge frozen-notes withdrawal succeeded: deposit=${DEPOSIT_AMOUNT} claim=${claimReceipt.txHash} transfer=${transferReceipt.txHash}`,
        );
        return;
      }

      const {
        receipt: withdrawReceipt,
        operation: withdrawOperation,
        initiation: withdrawInitiation,
      } = await withdraw(signer, bob, bobL1Recipient, DEPOSIT_AMOUNT);
      expect(await balanceOf(bob)).toBe(0n);

      // Reconstruct the L2->L1 message hash so we can look up the membership witness.
      const expectedContent = getWithdrawContentHash(bobL1Recipient, DEPOSIT_AMOUNT);
      const expectedMessageHash = computeL2ToL1MessageHash({
        l2Sender: contract.address,
        l1Recipient: EthAddress.fromString(portalAddress.toString()),
        content: expectedContent,
        rollupVersion: new Fr(BigInt(rollupVersion)),
        chainId: new Fr(l1ChainId),
      });

      // Outbox root is populated on epoch-proof submission, so we advance L1 time to the
      // next epoch via cheat codes and wait for the proof to land before computing the
      // membership witness. Mirrors CrossChainMessagingTest.advanceToEpochProven.
      logger.info('Advancing L1 to next epoch and waiting for withdraw tx to be proven');
      const rollup = new RollupContract(l1Client, rollupAddress.toString());
      const withdrawBlock = await aztecNode.getBlock(withdrawReceipt.blockNumber!);
      if (!withdrawBlock) {
        throw new Error(`Could not fetch withdraw block ${withdrawReceipt.blockNumber}`);
      }
      const withdrawEpoch = await rollup.getEpochNumberForCheckpoint(withdrawBlock.checkpointNumber);
      await cheatCodes.rollup.advanceToEpoch(EpochNumber(withdrawEpoch + 1));
      await waitForProven(aztecNode, withdrawReceipt, { provenTimeout: 500 });

      logger.info('Computing L2->L1 membership witness');
      const witness = await retryUntil(
        () => computeL2ToL1MembershipWitness(aztecNode, expectedMessageHash, withdrawReceipt.txHash),
        'membership witness',
        240,
        2,
      );
      if (!witness) {
        throw new Error('L2 to L1 message not found');
      }
      const epochNumber = BigInt(witness.epochNumber);
      const leafIndex = witness.leafIndex;
      const siblingPath = witness.siblingPath.toFields().map(field => field.toString() as Hex);

      const isFrozenWithdraw = scenario === BridgeExitScenario.FrozenWithdraw;
      let finalizationCheckpointNumber = withdrawBlock.checkpointNumber;
      let frozenArchiveRoot: Fr | undefined;
      if (isFrozenWithdraw) {
        logger.info('Freezing TEEPortal before claiming the proven withdrawal on L1');
        await l1Client.waitForTransactionReceipt({ hash: await portal.write.freeze() });
        finalizationCheckpointNumber = CheckpointNumber.fromBigInt(
          (await portal.read.$freezeCheckpointNumber()) as bigint,
        );
        frozenArchiveRoot = Fr.fromHexString((await portal.read.$freezeArchive()) as Hex);
      }

      logger.info('Advancing L2 once so the checkpoint archive root is available for witness generation');
      await advanceL2Block(alice);

      // The TEE finalization signs the archive root that L1 will read from
      // Rollup.archiveAt(checkpointNumber). For the frozen path this must be the
      // checkpoint captured by TEEPortal.freeze, because withdrawPendingMessage verifies
      // the same finalization signature against $freezeArchive.
      const archive = await resolveArchiveForCheckpoint(rollup, finalizationCheckpointNumber);
      if (frozenArchiveRoot && !archive.root.equals(frozenArchiveRoot)) {
        throw new Error(`Frozen archive ${frozenArchiveRoot} does not match resolved archive ${archive.root}`);
      }
      const archiveAnchorBlockHash = await archive.witnessReferenceBlock.hash();
      const archiveRoot = archive.root;
      const operationAnchorBlockHash = await withdrawOperation.anchorBlockHeader.hash();
      const anchorBlockHashMembershipWitness = await aztecNode.getBlockHashMembershipWitness(
        archiveAnchorBlockHash,
        operationAnchorBlockHash,
      );
      if (!anchorBlockHashMembershipWitness) {
        throw new Error(`Operation anchor block ${operationAnchorBlockHash} is not in archive ${archiveRoot}`);
      }
      const { effects: initiationEffects, hints: initiationHints } = await produceAncestorEffectsHints(
        aztecNode,
        withdrawReceipt.txHash,
        archiveAnchorBlockHash,
      );
      const finalizationInput = {
        archiveRoot,
        creationEffects: initiationEffects,
        hints: initiationHints,
        signature: withdrawInitiation.exitSignatures[0],
        exit: { l1Recipient: bobL1Recipient, amount: DEPOSIT_AMOUNT },
        anchorBlockHashMembershipWitness,
      };
      const finalization = isFrozenWithdraw
        ? await signer.signFrozenExitFinalization(finalizationInput)
        : await signer.signExitFinalization(finalizationInput);
      expect(finalization.messageHash.equals(expectedMessageHash.toBuffer())).toBe(true);

      const bobL1BalanceBefore = (await token.read.balanceOf([bobL1Recipient.toString()])) as bigint;

      if (isFrozenWithdraw) {
        logger.info('Claiming frozen proven withdrawal on L1 via TEEPortal.withdrawPendingMessage');
        await l1Client.waitForTransactionReceipt({
          hash: await portal.write.withdrawPendingMessage([
            bobL1Recipient.toString() as Hex,
            DEPOSIT_AMOUNT,
            epochNumber,
            leafIndex,
            siblingPath,
            siblingPath,
            `0x${finalization.initiationDigest.toString('hex')}` as Hex,
            `0x${finalization.signature.toString('hex')}` as Hex,
          ]),
        });
      } else {
        logger.info('Claiming on L1 via TEEPortal.withdraw');
        await l1Client.waitForTransactionReceipt({
          hash: await portal.write.withdraw([
            bobL1Recipient.toString() as Hex,
            DEPOSIT_AMOUNT,
            epochNumber,
            leafIndex,
            siblingPath,
            BigInt(archive.checkpointNumber),
            `0x${finalization.initiationDigest.toString('hex')}` as Hex,
            `0x${finalization.signature.toString('hex')}` as Hex,
          ]),
        });
      }

      const bobL1BalanceAfter = (await token.read.balanceOf([bobL1Recipient.toString()])) as bigint;
      expect(bobL1BalanceAfter - bobL1BalanceBefore).toBe(DEPOSIT_AMOUNT);

      const portalBalanceAfterWithdraw = (await token.read.balanceOf([portalAddress.toString()])) as bigint;
      expect(portalBalanceAfterWithdraw).toBe(0n);

      logger.info(
        `Bridge round-trip succeeded: deposit=${DEPOSIT_AMOUNT} claim=${claimReceipt.txHash} transfer=${transferReceipt.txHash} withdraw=${withdrawReceipt.txHash}`,
      );
    },
    TIMEOUT,
  );
});
