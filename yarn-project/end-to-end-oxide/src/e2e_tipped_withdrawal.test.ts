import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { buildProcessWithdrawalRequest } from '@oxide/oxide-client/atlatl/index.js';

import { jest } from '@jest/globals';

import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const PROCESSOR_TIP = 30n;
const PROVER_TIP = 70n;
const NET_AMOUNT = DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_tipped_withdrawal', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    factory = new PortalFactory(rollupSetup);
    ({ accounts } = rollupSetup.context);
    [alice, bob] = accounts;
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'pays L1 recipient the amount minus tips and leaves prover tip in the Portal escrow',
    async () => {
      const portal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      expect(await portal.getPortalBalance()).toBe(0n);

      logger.info('Alice deposits and claims');
      const { messageSecret, event } = await portal.deposit(alice, DEPOSIT_AMOUNT);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await portal.claim(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex, messageKey);
      expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);

      logger.info('Alice transfers to Bob on L2');
      await portal.transfer(alice, bob, DEPOSIT_AMOUNT);
      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);

      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      const processorAddress = EthAddress.fromString(
        rollupSetup.context.deployL1ContractsValues.l1Client.account.address,
      );
      const processorBalanceBefore = await portal.getPublicTokenBalance(processorAddress);

      logger.info(
        `Bob initiates a withdraw of ${DEPOSIT_AMOUNT} with processorTip=${PROCESSOR_TIP}, proverTip=${PROVER_TIP}`,
      );
      const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, PROCESSOR_TIP, PROVER_TIP);
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      expect(await portal.getPrivateBalance(bob)).toBe(0n);
      expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(bobBalanceBefore);

      logger.info('Finalising on L1 through Pool.processWithdrawals');
      const archiveRoot = await rollupSetup.ensureArchiveRootForReceipt(initiation.receipt);
      const request = await buildProcessWithdrawalRequest(
        {
          portal: portal.portal,
          node: rollupSetup.context.aztecNode,
          signer: portal.signer,
          contract: portal.contract.address,
        },
        { txHash: initiation.receipt.txHash, archiveRoot, withdrawalIndex: 0 },
      );

      await portal.pool.processWithdrawals(portal.portal.address, [request], 0n, { waitForReceipt: true });

      // Recipient gets `amount - tips`; processor gets the processor tip; the prover tip stays
      // in escrow waiting for the future prover-claim flow.
      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(NET_AMOUNT);
      expect((await portal.getPublicTokenBalance(processorAddress)) - processorBalanceBefore).toBe(PROCESSOR_TIP);
      expect(await portal.getPortalBalance()).toBe(PROVER_TIP);
    },
    TIMEOUT,
  );
});
