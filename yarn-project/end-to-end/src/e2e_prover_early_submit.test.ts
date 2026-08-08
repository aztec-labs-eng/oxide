import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { Fr } from '@aztec/foundation/curves/bn254';
import { createNamespacedSafeJsonRpcServer } from '@aztec/foundation/json-rpc/server';
import { retryUntil } from '@aztec/foundation/retry';
import { AztecNodeApiSchema } from '@aztec/stdlib/interfaces/client';
import { type ProverNodeApi, ProverNodeApiSchema } from '@aztec/stdlib/interfaces/server';

import { ProfitablePartialEpochProofStarter } from '@oxide/atlatl-oxide/index.js';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js/chainlink_price_oracle.js';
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
// The prover tip matches the manager's profit target — the largest value its farming gate quotes for. The
// factory leaves the gas-price ceiling at 0, so the quote itself is zero and profitability rides on the tip
// (the oracle prices gas as free); the starter still consults the manager on the quoting path under test.
const PROVER_TIP = 50n;
const FIXED_PROFIT_TOKEN = 50n;
const MAX_SUBSIDY_TOKEN = 1_000n;
const SUBSIDY_BUDGET = 1_000_000n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

// A trivial linear oracle: gas is free and token value maps 1:1, so any positive prover tip makes the
// partial epoch profitable. Keeps the test focused on discovery → early submission rather than pricing.
const priceOracle = {
  getGasCost: () => Promise.resolve(0n),
  getNativeTokenPrice: (value: bigint) => Promise.resolve(value),
  getTokenPrice: (_token: EthAddress, value: bigint) => Promise.resolve(value),
  getTokenAmountForNative: (_token: EthAddress, nativeValue: bigint, _roundUp: boolean) => Promise.resolve(nativeValue),
} as unknown as ChainlinkPriceOracle;

describe('e2e_prover_early_submit', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let portal: Portal;
  let alice: AztecAddress;

  let httpServer: Server;
  let starter: ProfitablePartialEpochProofStarter;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // Routes the prover node's proof submissions through a FirstProverProofSubmitter so a partial
    // proof atomically captures first-prover status in the Pool.
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 1, mode: 'prover' });
    factory = new PortalFactory(rollupSetup);
    [alice] = rollupSetup.context.accounts;

    portal = await factory.deployPortal({
      mintAmount: DEPOSIT_AMOUNT,
      fixedProfitToken: FIXED_PROFIT_TOKEN,
      maxSubsidyToken: MAX_SUBSIDY_TOKEN,
      subsidyBudget: SUBSIDY_BUDGET,
    });

    logger.info('Alice deposits so she has a private balance to withdraw');
    const sharedSecretSalt = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt);
    await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
    await portal.storeDeposit(alice, DEPOSIT_AMOUNT, sharedSecretSalt, event!.leafIndex);

    // Serve the in-process node (root, `node` namespace) and prover node (`prover` namespace, at `/prover`)
    // over one HTTP endpoint so the starter can reach them the way it does in production.
    const { aztecNode } = rollupSetup.context;
    // `context.proverNode` is the node running the prover subsystem; its `getProverNode()` is the
    // ProverNode that implements the prover-node RPC surface (getJobs / startProof / getL2Tips).
    const proverNode = rollupSetup.context.proverNode?.getProverNode();
    if (!proverNode) {
      throw new Error("Prover node is required for this test (create the RollupSetup with `mode: 'prover'`)");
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

    starter = await ProfitablePartialEpochProofStarter.createWithWithdrawalSubsidyManager({
      nodeUrl,
      l1Client: rollupSetup.context.deployL1ContractsValues.l1Client,
      poolAddress: portal.pool.address,
      portalAddresses: [portal.portal.address],
      subsidyManagerAddresses: [portal.withdrawalSubsidyManagerAddress],
      rewardRecipient: EthAddress.fromString(rollupSetup.context.deployL1ContractsValues.l1Client.account.address),
      priceOracle,
      onError: error => logger.error(`Starter error: ${error}`),
    });
  }, TIMEOUT);

  afterAll(async () => {
    await starter?.stop();
    await new Promise<void>((resolve, reject) =>
      httpServer ? httpServer.close(err => (err ? reject(err) : resolve())) : resolve(),
    );
    await rollupSetup.teardown();
  });

  it(
    'submits a partial epoch proof through the FirstProverProofSubmitter once a tipped withdrawal is checkpointed',
    async () => {
      // Nothing else proves the in-progress epoch (no epoch advance / waitForReceiptProven), so a rise
      // in the proven checkpoint can only come from the starter's partial proof.
      const provenBefore = await rollupSetup.rollup.getProvenCheckpointNumber();

      await starter.start();

      logger.info(`Alice withdraws with proverTip=${PROVER_TIP}`);
      await portal.withdraw(alice, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT, PROCESSOR_TIP, PROVER_TIP);

      logger.info('Waiting for the starter to early-submit a partial proof (proven checkpoint advances)');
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
