import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { Fr } from '@aztec/foundation/curves/bn254';
import { createNamespacedSafeJsonRpcServer } from '@aztec/foundation/json-rpc/server';
import { retryUntil } from '@aztec/foundation/retry';
import { AztecNodeApiSchema } from '@aztec/stdlib/interfaces/client';
import { type ProverNodeApi, ProverNodeApiSchema } from '@aztec/stdlib/interfaces/server';

import { ProfitablePartialEpochPublisher } from '@oxide/atlatl-oxide/index.js';

import { PriceOracle } from '@atlatl/atlatl-js/profitable_partial_epoch_policy/index.js';
import { jest } from '@jest/globals';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const WITHDRAW_AMOUNT = 400n;
const PROCESSOR_TIP = 0n;
const PROVER_TIP = 20n;

// The withdrawal subsidy manager offers a non-zero prover subsidy on top of the tip. It must exceed
// PROVER_TIP so the subsidy is positive; the factory leaves the gas-price ceiling at 0, so the prover's net
// take is topped up to exactly FIXED_PROFIT_TOKEN (a subsidy of `FIXED_PROFIT_TOKEN − PROVER_TIP`).
const FIXED_PROFIT_TOKEN = 50n;
const MAX_SUBSIDY_TOKEN = 1_000n;
const SUBSIDY_BUDGET = 1_000_000n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

// A trivial linear oracle: gas is free and token value maps 1:1, so any positive prover tip makes the
// partial epoch profitable. Keeps the test focused on discovery → early submission rather than pricing.
const priceOracle: PriceOracle = {
  getGasCost: () => Promise.resolve(0n),
  getBaseFee: () => Promise.resolve(0n),
  getNativeTokenPrice: value => Promise.resolve(value),
  getTokenPrice: (_token, value) => Promise.resolve(value),
  getTokenAmountForNative: (_token, nativeValue, _roundUp) => Promise.resolve(nativeValue),
};

describe('e2e_prover_early_submit', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let portal: Portal;
  let alice: AztecAddress;

  let httpServer: Server;
  let publisher: ProfitablePartialEpochPublisher;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 1 });
    factory = new PortalFactory(rollupSetup);
    [alice] = rollupSetup.context.accounts;

    portal = await factory.deployPortal({
      mintAmount: DEPOSIT_AMOUNT,
      subsidyManager: 'withdrawal',
      fixedProfitToken: FIXED_PROFIT_TOKEN,
      maxSubsidyToken: MAX_SUBSIDY_TOKEN,
      subsidyBudget: SUBSIDY_BUDGET,
    });

    // Route the prover node's proof submissions through the wrapper so a partial proof atomically
    // captures first-prover status in the Pool.
    logger.info('Deploying FirstProverProofSubmitter and pointing the prover node at it');
    await rollupSetup.routeProofsThroughSubmitter(portal.pool.address);

    logger.info('Alice deposits so she has a private balance to withdraw');
    const sharedSecretSalt = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt);
    await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
    await portal.storeUnclaimedDeposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt, event!.leafIndex);

    // Serve the in-process node (root, `node` namespace) and prover node (`prover` namespace, at `/prover`)
    // over one HTTP endpoint so the publisher can reach them the way it does in production.
    const { aztecNode } = rollupSetup.context;
    // `context.proverNode` is the node running the prover subsystem; its `getProverNode()` is the
    // ProverNode that implements the prover-node RPC surface (getJobs / startProof / getL2Tips).
    const proverNode = rollupSetup.context.proverNode?.getProverNode();
    if (!proverNode) {
      throw new Error('Prover node is required for this test (startProverNode must be enabled)');
    }

    const nodeHandler = createNamespacedSafeJsonRpcServer({ aztec: [aztecNode, AztecNodeApiSchema] })
      .getApp()
      .callback();
    const proverHandler = createNamespacedSafeJsonRpcServer({
      prover: [proverNode as unknown as ProverNodeApi, ProverNodeApiSchema],
    })
      .getApp('/prover')
      .callback();
    httpServer = createServer((req, res) => {
      if ((req.url ?? '').startsWith('/prover')) {
        void proverHandler(req, res);
      } else {
        void nodeHandler(req, res);
      }
    });
    await new Promise<void>(resolve => httpServer.listen(0, resolve));
    const nodeUrl = `http://localhost:${(httpServer.address() as AddressInfo).port}`;

    publisher = await ProfitablePartialEpochPublisher.createWithWithdrawalSubsidyManager({
      nodeUrl,
      l1Client: rollupSetup.context.deployL1ContractsValues.l1Client,
      poolAddress: portal.pool.address,
      portalAddresses: [portal.portal.address],
      subsidyManagerAddresses: [portal.subsidyManagerAddress],
      rewardRecipient: EthAddress.fromString(rollupSetup.context.deployL1ContractsValues.l1Client.account.address),
      priceOracle,
      onError: error => logger.error(`Publisher error: ${error}`),
    });
  }, TIMEOUT);

  afterAll(async () => {
    await publisher?.stop();
    await new Promise<void>((resolve, reject) =>
      httpServer ? httpServer.close(err => (err ? reject(err) : resolve())) : resolve(),
    );
    await rollupSetup.teardown();
  });

  it(
    'submits a partial epoch proof through the FirstProverProofSubmitter once a tipped withdrawal is checkpointed',
    async () => {
      // Nothing else proves the in-progress epoch (no epoch advance / waitForReceiptProven), so a rise
      // in the proven checkpoint can only come from the publisher's partial proof.
      const provenBefore = await rollupSetup.rollup.getProvenCheckpointNumber();

      await publisher.start();

      logger.info(`Alice withdraws with proverTip=${PROVER_TIP}`);
      await portal.withdraw(alice, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT, PROCESSOR_TIP, PROVER_TIP);

      logger.info('Waiting for the publisher to early-submit a partial proof (proven checkpoint advances)');
      await retryUntil(
        async () => (await rollupSetup.rollup.getProvenCheckpointNumber()) > provenBefore,
        'partial proof proven',
        300,
        2,
      );

      // The proof went through the FirstProverProofSubmitter, so the Pool must have captured the
      // prover node as first prover of the newly proven checkpoint.
      logger.info('Verifying the Pool captured first-prover status for the proven checkpoint');
      const proverId = rollupSetup.context.proverNode!.getProverNode()!.getProverId();
      const provenAfter = await rollupSetup.rollup.getProvenCheckpointNumber();
      const captures = await portal.pool.getFirstProverRecordedEvents({ checkpointNumber: provenAfter });
      expect(captures).toHaveLength(1);
      expect(captures[0].prover.toString()).toBe(proverId.toString());
    },
    TIMEOUT,
  );
});
