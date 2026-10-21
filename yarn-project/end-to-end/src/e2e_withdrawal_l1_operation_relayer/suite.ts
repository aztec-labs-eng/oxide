import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { sleep } from '@aztec-labs/foundation/sleep';

import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';
import {
  WITHDRAWAL_RELAYER_POLL_INTERVAL_MS,
  depositToAlice,
  startWithdrawalRelayer,
  withdrawWithBroadcast,
} from '../test_utils/withdrawal_relayer.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n * 10n ** 18n;
// Both tips are nonzero, so a tip dropped or applied at the wrong stage shows in the balance assertions. The
// processor tip is the relayer's payout and clears the gas-priced `minPayout` at the stubbed 2000 USD/ETH feed.
const PROCESSOR_TIP = 100n * 10n ** 18n;
const PROVER_TIP = 70n * 10n ** 18n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

type DeploymentMode = 'current' | 'historical';

/**
 * Registers the suite for the deployment modes in `modes`. Each shard file calls this with one mode, so CI runs the
 * shards in parallel. Each shard creates its own rollup.
 */
export function describeWithdrawalL1OperationRelayer(name: string, modes: readonly DeploymentMode[]): void {
  describe(name, () => {
    let rollupSetup: RollupSetup;
    const logger = getLogger();

    jest.setTimeout(TIMEOUT);

    beforeAll(async () => {
      rollupSetup = await RollupSetup.create();
    }, TIMEOUT);

    afterAll(() => rollupSetup.teardown());

    it.each(modes)(
      'finalizes a %s withdrawal while pinned to the current deployment',
      async mode => {
        const { accounts, wallet } = rollupSetup.context;
        const portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });
        const { contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] });
        const pinned =
          mode === 'current'
            ? undefined
            : {
                portal: await new PortalFactory(rollupSetup).deployPortal(),
                broadcaster: (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract,
              };
        const { store, relayer, executor, waitForOperation, stop } = await startWithdrawalRelayer(
          rollupSetup,
          portal,
          broadcaster,
          pinned,
        );
        try {
          logger.info('Alice deposits');
          await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);

          logger.info('Alice submits the initiation + finalization request broadcast as one L2 tx');
          const { operationId, broadcastCalldata, receipt } = await withdrawWithBroadcast(
            rollupSetup,
            portal,
            broadcaster,
            {
              l1Recipient: BOB_L1_RECIPIENT,
              amount: DEPOSIT_AMOUNT,
              processorTip: PROCESSOR_TIP,
              proverTip: PROVER_TIP,
            },
          );
          const discovered = await waitForOperation(operationId);
          expect(discovered.target.equals(portal.withdrawalSubsidyAddress)).toBe(true);
          expect(discovered.calldata.equals(broadcastCalldata)).toBe(true);
          expect(discovered.condition).toEqual(L1OperationCondition.messageInOutbox());

          // No Outbox root covers the initiation yet, so the operation is held `waiting`: no enclave call, no
          // simulation, no retry budget spent.
          expect(discovered.status).toBe('waiting');
          await sleep(2 * WITHDRAWAL_RELAYER_POLL_INTERVAL_MS);
          const stillWaiting = (await store.getPendingL1Operation(operationId))!;
          expect(stillWaiting.status).toBe('waiting');
          expect(stillWaiting.attempts).toBe(0);
          expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
          logger.info('Waiting for the initiation to prove so the Outbox carries the message');
          await rollupSetup.waitForReceiptProven(receipt);

          await waitForOperation(operationId, row => row.status === 'executed');

          await sleep(2 * WITHDRAWAL_RELAYER_POLL_INTERVAL_MS);
          // The portal paid Bob the net, the executor swept the processor tip to the relayer key, and the prover
          // tip stayed behind for the prover claim.
          expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(
            DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP,
          );
          expect(await portal.getPublicTokenBalance(relayer)).toBe(PROCESSOR_TIP);
          expect(await portal.getPublicTokenBalance(executor)).toBe(0n);
          expect(await portal.getPublicTokenBalance(portal.portal.address)).toBe(PROVER_TIP);
          logger.info(`Withdrawal finalized; relayer ${relayer} earned ${PROCESSOR_TIP}`);
        } finally {
          await stop();
        }
      },
      TIMEOUT,
    );
  });
}
