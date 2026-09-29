import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { Fr } from '@aztec/foundation/curves/bn254';
import {
  createNamespacedSafeJsonRpcServer,
  getApiKeyAuthMiddleware,
  sha256Hash,
} from '@aztec/foundation/json-rpc/server';
import { retryUntil } from '@aztec/foundation/retry';
import { AztecNodeApiSchema } from '@aztec/stdlib/interfaces/client';
import { type ProverNodeApi, ProverNodeApiSchema, createProverNodeAdminClient } from '@aztec/stdlib/interfaces/server';

import { ChainlinkPriceOracle } from '@oxide/oxide-relayer/price_oracle/chainlink_price_oracle.js';
import { ProfitablePartialEpochProofStarter } from '@oxide/oxide-relayer/prover/prover_claim/profitable_partial_epoch_proof_starter.js';

import { jest } from '@jest/globals';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;

// Both under the protocol's per-tx amount cap (`OxideConstants.TX_AMOUNT_CAP`, 2583e18).
const DEPOSIT_AMOUNT = 2_000n * 10n ** 18n;
const WITHDRAW_AMOUNT = 1_000n * 10n ** 18n;
const PROCESSOR_TIP = 0n;
// Break-even for the epoch is the 640k proof-submission gas at the live anvil price, valued through the feed:
// ~$1.28 at 1 gwei / $2000. The tip clears that by ~10x, so the epoch stays profitable even if the chain's
// price climbs — this suite is about discovery → early submission, not about the margin.
const PROVER_TIP = 15n * 10n ** 18n;
// The prover subsidy is configured and funded but its per-claim subsidy is zero, so the quoted subsidy is
// identically zero and the reward is the prover tip alone. The starter still exercises the quoting path.
const SUBSIDY_PRICING = {
  withdrawalSubsidyStartPriceWei: 1_000n * 10n ** 9n,
  maxSubsidyPerWithdrawal: 1_000n,
  subsidyPerProverClaim: 0n,
};
const SUBSIDY_BUDGET = 1_000_000n;

const PROVER_NODE_API_KEY = 'e2e-prover-node-api-key';

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_prover_early_submit', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let portal: Portal;
  let alice: AztecAddress;

  let httpServer: Server;
  let starter: ProfitablePartialEpochProofStarter;
  let priceOracle: ChainlinkPriceOracle;
  let proverNodeUrl: string;
  let startProof: jest.SpiedFunction<ProverNodeApi['startProof']>;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // Routes the prover node's proof submissions through a FirstProverProofSubmitter so a partial
    // proof atomically captures first-prover status in the Portal.
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 1, mode: 'prover' });
    factory = new PortalFactory(rollupSetup);
    [alice] = rollupSetup.context.accounts;

    const l1Client = rollupSetup.context.deployL1ContractsValues.l1Client;
    priceOracle = new ChainlinkPriceOracle(l1Client, { chainId: BigInt(l1Client.chain!.id) });

    portal = await factory.deployPortal({
      mintAmount: DEPOSIT_AMOUNT,
      subsidyPricing: SUBSIDY_PRICING,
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
    startProof = jest.spyOn(proverNode as unknown as ProverNodeApi, 'startProof');
    // The prover node's admin API requires an API key, like a real `aztec start` admin server.
    const proverHandler = createNamespacedSafeJsonRpcServer(
      { prover: [proverNode as unknown as ProverNodeApi, ProverNodeApiSchema] },
      { middlewares: [getApiKeyAuthMiddleware(sha256Hash(PROVER_NODE_API_KEY))] },
    )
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
    proverNodeUrl = `${nodeUrl}/prover`;

    starter = await ProfitablePartialEpochProofStarter.create({
      nodeUrl,
      proverNodeApiKey: PROVER_NODE_API_KEY,
      l1Client: rollupSetup.context.deployL1ContractsValues.l1Client,
      portalAddress: portal.portal.address,
      proverSubsidyAddress: portal.proverSubsidyAddress,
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

  it('rejects a prover node call without the API key', async () => {
    await expect(createProverNodeAdminClient(proverNodeUrl).getJobs()).rejects.toThrow(/Error 401/);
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

      // The proof went through the FirstProverProofSubmitter, so the Portal must have captured the
      // prover node as first prover of the newly proven checkpoint.
      logger.info('Verifying the Portal captured first-prover status for the proven checkpoint');
      const proverId = rollupSetup.context.proverNode!.getProverNode()!.getProverId();
      const provenAfter = await rollupSetup.rollup.getProvenCheckpointNumber();
      const captures = await portal.portal.getFirstProverRecordedEvents({ checkpointNumber: provenAfter });
      expect(captures).toHaveLength(1);
      expect(captures[0].prover.toString()).toBe(proverId.toString());

      // The starter's own request reached the prover node through the API key check. The automatic full proof at
      // the end of an epoch also advances the proven tip, so the assertions above alone do not show this.
      expect(startProof).toHaveBeenCalled();
      await expect(startProof.mock.results[0].value).resolves.toEqual(expect.any(String));
    },
    TIMEOUT,
  );
});
