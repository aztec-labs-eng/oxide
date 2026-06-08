import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { buildProcessWithdrawalRequest } from '@oxide/oxide-client/atlatl/index.js';

import { jest } from '@jest/globals';

import { BridgeFactory } from './test_utils/bridge_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const PROCESSOR_TIP = 30n;
const PROVER_TIP = 70n;
const NET_AMOUNT = DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_tipped_withdrawal', () => {
  let rollupSetup: RollupSetup;
  let factory: BridgeFactory;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    factory = new BridgeFactory(rollupSetup);
    ({ accounts } = rollupSetup.context);
    [alice, bob] = accounts;
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'pays L1 recipient the amount minus tips and leaves prover tip in the Portal escrow',
    async () => {
      const bridge = await factory.deployBridge({ mintAmount: DEPOSIT_AMOUNT });
      expect(await bridge.getBridgeBalance()).toBe(0n);

      logger.info('Alice deposits and claims');
      const { messageSecret, event } = await bridge.deposit(alice, DEPOSIT_AMOUNT);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await bridge.claim(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex, messageKey);
      expect(await bridge.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT);
      expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);

      logger.info('Alice transfers to Bob on L2');
      await bridge.transfer(alice, bob, DEPOSIT_AMOUNT);
      expect(await bridge.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);

      const bobBalanceBefore = await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT);
      const processorAddress = EthAddress.fromString(
        rollupSetup.context.deployL1ContractsValues.l1Client.account.address,
      );
      const processorBalanceBefore = await bridge.getPublicTokenBalance(processorAddress);

      logger.info(
        `Bob initiates a withdraw of ${DEPOSIT_AMOUNT} with processorTip=${PROCESSOR_TIP}, proverTip=${PROVER_TIP}`,
      );
      const initiation = await bridge.withdraw(bob, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, PROCESSOR_TIP, PROVER_TIP);
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      expect(await bridge.getPrivateBalance(bob)).toBe(0n);
      expect(await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(bobBalanceBefore);

      logger.info('Finalising on L1 through Pool.processWithdrawals');
      const archiveRoot = await rollupSetup.ensureArchiveRootForReceipt(initiation.receipt);
      const request = await buildProcessWithdrawalRequest(
        {
          portal: bridge.portal,
          node: rollupSetup.context.aztecNode,
          signer: bridge.signer,
          contract: bridge.contract.address,
        },
        { txHash: initiation.receipt.txHash, archiveRoot, withdrawalIndex: 0 },
      );

      await bridge.pool.processWithdrawals(bridge.portal.address, [request], 0n, { waitForReceipt: true });

      // Recipient gets `amount - tips`; processor gets the processor tip; the prover tip stays
      // in escrow waiting for the future prover-claim flow.
      expect((await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(NET_AMOUNT);
      expect((await bridge.getPublicTokenBalance(processorAddress)) - processorBalanceBefore).toBe(PROCESSOR_TIP);
      expect(await bridge.getBridgeBalance()).toBe(PROVER_TIP);
    },
    TIMEOUT,
  );
});
