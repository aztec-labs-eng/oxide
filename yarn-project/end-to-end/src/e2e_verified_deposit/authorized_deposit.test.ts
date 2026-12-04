import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall, toSimulateOptions } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import type { PrivateCallExecutionResult, TxHash } from '@aztec-labs/stdlib/tx';

import { type DepositEvent, OxidePortalAbi } from '@oxide/l1-contracts';
import { type AuthorizationWitness, computeAuthorizationWitness } from '@oxide/oxide-client/authorization_witness.js';
import { authorizationWitnessToAbi, authorize } from '@oxide/oxide-client/verified_deposit.js';
import { type DepositAuthorization, authorizationLeaf } from '@oxide/oxide-lib/authorization.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';

import { jest } from '@jest/globals';

import { PortalFactory, TX_AMOUNT_CAP } from '../test_utils/portal/portal_factory.js';
import {
  VERIFIED_TIER,
  VERIFIED_TIER_LIMIT,
  type VerifiedDeposit,
  deployTestDepositor,
  deployVerifiedDeposit,
  depositThroughTestDepositor,
} from '../test_utils/portal/verified_deposit.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

// The rollup boot and the deploy of the portal exceed the default budget on 2-core CI runners.
const TIMEOUT = 1_200_000;

const DAY = 24n * 60n * 60n;

// A deposit of three parts. It is above the per-transaction cap of the portal and below the limit of the tier.
const DEPOSIT_AMOUNT = 3n * TX_AMOUNT_CAP;

// The smallest amount that the bucket gate refuses. A deposit of this amount passes only with an authorization.
const ABOVE_TX_CAP = TX_AMOUNT_CAP + 1n;

// The amounts of one authorized deposit and one deposit with no authorization to the same account. Their sum is at most
// the maximum note size, so one transfer of the sum spends a note of each.
const AUTHORIZED_AMOUNT = 300n;
const UNAUTHORIZED_AMOUNT = 200n;

// The L1 recipient of the withdrawal. No other case pays this address.
const L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);

// Portal addresses that hold no contract. `DepositAuth` sends an authorization to each address that has a limit.
const OTHER_PORTALS = [1, 2, 3].map(i => EthAddress.fromString(`0x${`a${i}`.padStart(40, '0')}`));

// A second tier on the policy of `VERIFIED_TIER`. Its limit equals that of `VERIFIED_TIER` at the first other portal,
// and is higher at the portal of the suite.
const HELD_TIER = 1;

/** An authorization that Alice sent, and the transaction that sent it. */
interface SentAuthorization {
  authorization: DepositAuthorization;
  txHash: TxHash;
}

// The cases share one portal and run in declaration order. The cases before the proof use a checkpoint log
// witness. The proof moves the proven tip, and the later cases use an Outbox witness.
describe('authorize on Aztec -> deposit on L1 -> store, spend and withdraw', () => {
  let rollupSetup: RollupSetup;
  let verified: VerifiedDeposit;
  let alice: AztecAddress;
  let bob: AztecAddress;
  let l1Sender: EthAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  // The shared secret salt of every authorization of Alice.
  const salt = Fr.random();
  // The deadline of the authorizations that do not expire in this suite.
  let deadline: bigint;
  // Set by the first case. Later cases use this authorization again.
  let sent: SentAuthorization;
  let logWitness: AuthorizationWitness;
  let firstDepositParts: DepositEvent[];
  // Set by the deposit with an Outbox witness. The withdrawal spends its first part.
  let secondDepositParts: DepositEvent[];

  const l1Client = () => rollupSetup.context.deployL1ContractsValues.l1Client;
  const l1Timestamp = async () => (await l1Client().getBlock()).timestamp;
  const provenCheckpoint = () => verified.checkpointLog.getProvenCheckpointNumber();

  const leafOf = (authorization: DepositAuthorization) =>
    authorizationLeaf(verified.authorizationDomain, authorization);

  /** Alice authorizes `depositor` at the portal. */
  const authorizeDepositor = (depositor: EthAddress, authorizationDeadline = deadline) =>
    authorize(
      verified.depositAuth,
      {
        user: alice,
        portal: verified.portal.portal.address,
        depositor,
        salt,
        tier: VERIFIED_TIER,
        held: VERIFIED_TIER,
        deadline: authorizationDeadline,
      },
      { from: alice },
    );

  /** The witness that L1 accepts now for an authorization: of the checkpoint log, or of the Outbox after the proof. */
  const witnessOf = async ({ authorization, txHash }: SentAuthorization) => {
    const witness = await computeAuthorizationWitness({
      chain: rollupSetup.context.aztecNode,
      rollup: verified.checkpointLog,
      txHash,
      leaf: leafOf(authorization),
    });
    if (!witness) {
      throw new Error(`L1 has no root for the authorization of ${txHash}`);
    }
    return witness;
  };

  /** One L1 call that authorizes and deposits. The defaults are the `TestDepositor` and the authorization of the first case. */
  const authorizeAndDeposit = (args: {
    witness: AuthorizationWitness;
    amount: bigint;
    authorization?: DepositAuthorization;
    testDepositor?: EthAddress;
  }) =>
    depositThroughTestDepositor(verified.portal.portal, {
      testDepositor: verified.testDepositor,
      authorization: sent.authorization,
      ...args,
    });

  beforeAll(async () => {
    // Automine does not prove, so with the default one-epoch proof window the archiver prunes the chain mid-suite.
    rollupSetup = await RollupSetup.create({ setupOptions: { aztecProofSubmissionEpochs: 16 } });
    [alice, bob] = rollupSetup.context.accounts;
    l1Sender = EthAddress.fromString(l1Client().account.address);

    // The `TestDepositor` makes two deposits of `DEPOSIT_AMOUNT` and some small deposits.
    verified = await deployVerifiedDeposit(new PortalFactory(rollupSetup), {
      owner: alice,
      mintAmount: 3n * DEPOSIT_AMOUNT,
    });

    // Limits at more portal addresses, for the cases that authorize several portals in one transaction.
    const { depositAuth, credentials } = verified;
    const { wallet } = rollupSetup.context;
    await new BatchCall(
      wallet,
      OTHER_PORTALS.map(portal => depositAuth.methods.set_limit(VERIFIED_TIER, portal, TX_AMOUNT_CAP)),
    ).send({ from: alice });
    await new BatchCall(wallet, [
      // eslint-disable-next-line camelcase
      depositAuth.methods.add_tier({ credentials: credentials.address, policy_id: 0 }),
      depositAuth.methods.set_limit(HELD_TIER, OTHER_PORTALS[0], TX_AMOUNT_CAP),
      depositAuth.methods.set_limit(HELD_TIER, verified.portal.portal.address, VERIFIED_TIER_LIMIT + 1n),
    ]).send({ from: alice });

    deadline = (await l1Timestamp()) + DAY;
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it('a depositor authorizes with a checkpoint log witness and deposits before the epoch is proven', async () => {
    const { portal, credentials, testDepositor } = verified;
    await credentials.methods.issue(0, deadline + 30n * DAY).send({ from: alice });

    sent = await authorizeDepositor(testDepositor);
    const authorizedAt = Date.now();
    expect(sent.authorization.maxAmount).toBe(VERIFIED_TIER_LIMIT);

    logWitness = await witnessOf(sent);
    expect(logWitness.fromOutbox).toBe(false);
    expect(logWitness.checkpointNumber).toBeGreaterThan(await provenCheckpoint());

    const { parts, receipt } = await authorizeAndDeposit({ witness: logWitness, amount: DEPOSIT_AMOUNT });
    const depositedAt = Date.now();
    firstDepositParts = parts;

    // No proof came between the witness and the deposit.
    const provenAtDeposit = await provenCheckpoint();
    expect(logWitness.checkpointNumber).toBeGreaterThan(provenAtDeposit);
    expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);

    const { aztecNode } = rollupSetup.context;
    const { blockNumber } = await aztecNode.getTxReceipt(sent.txHash);
    const authorizationBlock = await aztecNode.getBlock(blockNumber!);
    const depositBlock = await l1Client().getBlock({ blockNumber: receipt.blockNumber });
    logger.info(
      `[verified-deposit] checkpoint log witness of checkpoint ${logWitness.checkpointNumber}, with the proven tip at ` +
        `${provenAtDeposit}: authorize and deposit used ${receipt.gasUsed} gas (${parts.length} parts, path of ` +
        `${logWitness.path.length})`,
    );
    logger.info(
      `[verified-deposit] from the block of the authorization to the deposit on L1: ` +
        `${depositBlock.timestamp - authorizationBlock!.header.globalVariables.timestamp} s of L1 time, ` +
        `${((depositedAt - authorizedAt) / 1000).toFixed(1)} s of wall-clock time after the authorization was mined`,
    );
  });

  it('the deposit has one message for each part, and the account stores and spends each part', async () => {
    const { portal } = verified;
    expect(firstDepositParts.map(part => part.amount)).toEqual([TX_AMOUNT_CAP, TX_AMOUNT_CAP, TX_AMOUNT_CAP]);
    expect(new Set(firstDepositParts.map(part => part.messageKey.toString())).size).toBe(3);

    await rollupSetup.makeInboxMessageConsumable(...firstDepositParts.map(part => part.messageKey));
    for (const part of firstDepositParts) {
      await portal.storeDeposit(alice, part.amount, salt, part.leafIndex);
    }
    expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT);

    // Each transfer is at most the maximum note size, and spends one part.
    for (const part of firstDepositParts) {
      portal.transferOps(alice, bob, part.amount);
    }
    const result = await portal.submit(alice);

    expect(result.tokenOperation.deposits).toHaveLength(3);
    expect(await portal.getPrivateBalance(alice)).toBe(0n);
    expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
  });

  it('the account holds an authorized deposit and a deposit with no authorization in one balance, and spends both in one transaction', async () => {
    const { portal } = verified;
    const {
      parts: [authorized],
    } = await authorizeAndDeposit({ witness: await witnessOf(sent), amount: AUTHORIZED_AMOUNT });

    // The L1 account of the suite deposits with no authorization, so the bucket gate takes the deposit.
    await l1Client().waitForTransactionReceipt({
      hash: await portal.token.write.mint([l1Sender.toString(), UNAUTHORIZED_AMOUNT]),
    });
    await l1Client().waitForTransactionReceipt({
      hash: await portal.token.write.approve([portal.portal.address.toString(), UNAUTHORIZED_AMOUNT]),
    });
    const unauthorized = await portal.depositFor(alice, UNAUTHORIZED_AMOUNT);

    await rollupSetup.makeInboxMessageConsumable(authorized.messageKey, unauthorized.messageKey);
    await portal.storeDeposit(alice, authorized.amount, salt, authorized.leafIndex);
    await portal.store(unauthorized);
    expect(await portal.getPrivateBalance(alice)).toBe(AUTHORIZED_AMOUNT + UNAUTHORIZED_AMOUNT);

    const bobBalanceBefore = await portal.getPrivateBalance(bob);
    const result = await portal.transferOps(alice, bob, AUTHORIZED_AMOUNT + UNAUTHORIZED_AMOUNT).submit(alice);

    expect(result.tokenOperation.deposits).toHaveLength(2);
    expect(await portal.getPrivateBalance(alice)).toBe(0n);
    expect(await portal.getPrivateBalance(bob)).toBe(bobBalanceBefore + AUTHORIZED_AMOUNT + UNAUTHORIZED_AMOUNT);
  });

  it('the authorization message in the transaction effect is the leaf of the TypeScript encoder', async () => {
    const txEffect = await rollupSetup.context.aztecNode.getTxEffect(sent.txHash);

    expect(txEffect!.data.l2ToL1Msgs).toEqual([leafOf(sent.authorization)]);
  });

  it.each([
    [
      'another depositor',
      async () => ({ testDepositor: await deployTestDepositor(l1Client(), verified.portal.token, 1n) }),
    ],
    [
      'another recipient',
      async () => ({
        authorization: { ...sent.authorization, recipientCommitment: await computeRecipientCommitment(salt, bob) },
      }),
    ],
  ])('the portal rejects the authorization from %s', async (_name, change) => {
    // The same witness passes for the depositor and the recipient of the authorization.
    const witness = await witnessOf(sent);
    await authorizeAndDeposit({ witness, amount: 1n });

    await expect(authorizeAndDeposit({ witness, amount: 1n, ...(await change()) })).rejects.toThrow(
      /MerkleLib__InvalidRoot/,
    );
  });

  describe('a depositor that is an account', () => {
    // The L1 account of the suite holds the token and approves the portal, so only the missing authorization can fail
    // its deposit. Above the per-transaction cap, a deposit passes only with an authorization.
    const depositFromAccount = () =>
      l1Client().simulateContract({
        address: verified.portal.portal.address.toString(),
        abi: OxidePortalAbi,
        functionName: 'deposit',
        args: [sent.authorization.recipientCommitment.toString(), ABOVE_TX_CAP],
        account: l1Client().account,
      });

    beforeAll(async () => {
      const { token, portal } = verified.portal;
      await l1Client().waitForTransactionReceipt({
        hash: await token.write.mint([l1Sender.toString(), ABOVE_TX_CAP]),
      });
      await l1Client().waitForTransactionReceipt({
        hash: await token.write.approve([portal.address.toString(), ABOVE_TX_CAP]),
      });
    });

    it('the portal rejects a deposit above the per-transaction cap with no authorization', async () => {
      await expect(depositFromAccount()).rejects.toThrow(/Caps__TxLimitSurpassed/);
    });

    it('the cap that authorizeDeposit keeps does not last after its transaction', async () => {
      const own = await authorizeDepositor(l1Sender);
      const witness = await witnessOf(own);

      const hash = await l1Client().writeContract({
        address: verified.portal.portal.address.toString(),
        abi: OxidePortalAbi,
        functionName: 'authorizeDeposit',
        args: [
          own.authorization.recipientCommitment.toString(),
          own.authorization.maxAmount,
          own.authorization.deadline,
          authorizationWitnessToAbi(witness),
        ],
      });
      expect((await l1Client().waitForTransactionReceipt({ hash })).status).toBe('success');

      await expect(depositFromAccount()).rejects.toThrow(/Caps__TxLimitSurpassed/);
    });
  });

  it('each authorization has the limit of the requested tier, and the witness helper proves the second', async () => {
    const { depositAuth, testDepositor, portal } = verified;
    const { receipt } = await depositAuth.methods
      .authorize_portals(
        alice,
        [OTHER_PORTALS[0], portal.portal.address],
        testDepositor,
        salt,
        VERIFIED_TIER,
        HELD_TIER,
        deadline,
      )
      .send({ from: alice });

    // One message for each portal, in order. The held tier allows each limit, and each message has the limit of the
    // requested tier: equal to that of the held tier at the first portal, lower at the portal of the suite.
    const otherLeaf = authorizationLeaf(
      { ...verified.authorizationDomain, l1Portal: OTHER_PORTALS[0] },
      { ...sent.authorization, maxAmount: TX_AMOUNT_CAP },
    );
    const txEffect = await rollupSetup.context.aztecNode.getTxEffect(receipt.txHash);
    expect(txEffect!.data.l2ToL1Msgs).toEqual([otherLeaf, leafOf(sent.authorization)]);

    const witness = await witnessOf({ authorization: sent.authorization, txHash: receipt.txHash });
    await authorizeAndDeposit({ witness, amount: 1n });
  });

  it('an authorization for four portals reads the credential in one call', async () => {
    const { depositAuth, credentials, testDepositor, portal } = verified;
    const payload = await depositAuth.methods
      .authorize_portals(
        alice,
        [portal.portal.address, ...OTHER_PORTALS],
        testDepositor,
        salt,
        VERIFIED_TIER,
        VERIFIED_TIER,
        deadline,
      )
      .request();
    const simulation = await rollupSetup.context.wallet.simulateTx(payload, toSimulateOptions({ from: alice }));

    const calls = flattenCalls(simulation.privateExecutionResult.entrypoint);
    const callsTo = (address: AztecAddress) =>
      calls.filter(call => call.publicInputs.callContext.contractAddress.equals(address));
    expect(callsTo(depositAuth.address).map(call => call.publicInputs.l2ToL1Msgs.claimedLength)).toEqual([4]);
    expect(callsTo(credentials.address).map(call => call.publicInputs.callContext.isStaticCall)).toEqual([true]);
  });

  it('the portal rejects a checkpoint log witness after the proof of the checkpoint', async () => {
    const { aztecNode } = rollupSetup.context;
    await rollupSetup.waitForReceiptProven(await aztecNode.getTxReceipt(sent.txHash));
    expect(await provenCheckpoint()).toBeGreaterThanOrEqual(logWitness.checkpointNumber);

    await expect(authorizeAndDeposit({ witness: logWitness, amount: 1n })).rejects.toThrow(/MessageRoot__UseOutbox/);
  });

  it('after the proof, the same authorization passes with an Outbox witness', async () => {
    const { portal } = verified;
    const witness = await witnessOf(sent);
    expect(witness.fromOutbox).toBe(true);
    const balanceBefore = await portal.getPortalBalance();

    const { parts, receipt } = await authorizeAndDeposit({ witness, amount: DEPOSIT_AMOUNT });
    secondDepositParts = parts;

    expect(parts).toHaveLength(3);
    expect(await portal.getPortalBalance()).toBe(balanceBefore + DEPOSIT_AMOUNT);
    logger.info(
      `[verified-deposit] Outbox witness: authorize and deposit used ${receipt.gasUsed} gas ` +
        `(${parts.length} parts, path of ${witness.path.length})`,
    );
  });

  it('the portal rejects an expired authorization', async () => {
    const shortDeadline = (await l1Timestamp()) + 600n;
    const expiring = await authorizeDepositor(verified.testDepositor, shortDeadline);
    const witness = await witnessOf(expiring);
    // The authorization passes before the deadline.
    const { parts } = await authorizeAndDeposit({ authorization: expiring.authorization, witness, amount: 1n });
    // After the warp, the rollup refuses a checkpoint that does not insert these messages. The checkpoint of the warp
    // inserts only the messages that the node has synced, so insert them before the warp.
    await rollupSetup.makeInboxMessageConsumable(...parts.map(part => part.messageKey));

    // The automine sequencer owns L1 time, so the warp goes through it.
    await rollupSetup.context.aztecNodeService.getAutomineSequencer()!.warpTo(Number(shortDeadline) + 1);
    expect(await l1Timestamp()).toBeGreaterThan(shortDeadline);

    await expect(authorizeAndDeposit({ authorization: expiring.authorization, witness, amount: 1n })).rejects.toThrow(
      /OxidePortal__AuthorizationExpired/,
    );
  });

  it('the account withdraws the funds of an authorized deposit', async () => {
    const { portal } = verified;
    const [part] = secondDepositParts;
    await rollupSetup.makeInboxMessageConsumable(part.messageKey);
    await portal.storeDeposit(alice, part.amount, salt, part.leafIndex);
    const portalBalanceBefore = await portal.getPortalBalance();

    const initiation = await portal.withdraw(alice, L1_RECIPIENT, part.amount);
    await rollupSetup.waitForReceiptProven(initiation.receipt);
    await portal.finalizeWithdrawal(initiation, 0);

    expect(await portal.getPublicTokenBalance(L1_RECIPIENT)).toBe(part.amount);
    expect(await portal.getPortalBalance()).toBe(portalBalanceBefore - part.amount);
    expect(await portal.getPrivateBalance(alice)).toBe(0n);
  });
});

/** A private call and every call below it. */
function flattenCalls(call: PrivateCallExecutionResult): PrivateCallExecutionResult[] {
  return [call, ...call.nestedExecutionResults.flatMap(flattenCalls)];
}
