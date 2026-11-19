import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  encodeStablecoinWithdrawalRecover,
  stablecoinWithdrawalRecoveryDigest,
} from '@oxide/l1-contracts/stablecoin_withdrawal/recovery.js';
import { resolveWithdrawalArchive } from '@oxide/oxide-client/archive_ref.js';
import { buildWithdrawArgs } from '@oxide/oxide-client/atlatl/withdrawal_finalization.js';
import { buildStablecoinWithdrawal } from '@oxide/oxide-client/executors/stablecoin_withdrawal_executor.js';
import { encodeExecutorRelayerPayload } from '@oxide/oxide-lib/executor.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import type { Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { waitForL1 } from './test_utils/l1/l1.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;

const AMOUNT = 1_000n * 10n ** 18n;
const PROVER_TIP = 70n * 10n ** 18n;
/** Seconds the recovery signature stays valid. */
const RECOVERY_WINDOW = 3600n;
const RECOVERY_RECIPIENT = EthAddress.fromString(`0x${'5afe'.padStart(40, '0')}`);
const PAYOUT_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_stablecoin_withdrawal_recovery', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({
      setupOptions: { worldStateHistoryRetention: { type: 'rolling', checkpoints: 1 } },
    });
    [alice] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: AMOUNT });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'recovers a withdrawal after the node prunes its initiation block, to the recipient the recovery account signs for',
    async () => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      const executor = portal.stablecoinWithdrawalExecutor;
      const recoveryAccount = privateKeyToAccount(generatePrivateKey());
      await portal.depositAndStore(alice, AMOUNT);

      // Alice wants to withdraw to Bob through the stablecoin withdrawal executor.
      const { operation, recoverySalt } = buildStablecoinWithdrawal({
        from: alice,
        executor,
        recipient: PAYOUT_RECIPIENT,
        relayerTip: 0n,
        amount: AMOUNT,
        proverTip: PROVER_TIP,
        recoveryAccount: EthAddress.fromString(recoveryAccount.address),
      });
      const initiation = await portal.prebuiltOps(operation).submit(alice);
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      await rollupSetup.pruneWorldStateHistoryPast(initiation.receipt.blockNumber!);

      // The portal's withdraw arguments, as a finalization would send them. `recover` takes the same.
      const args = await buildWithdrawArgs(portal.l1Context(), {
        withdrawal: initiation.withdrawals[0],
        archiveRoot: await resolveWithdrawalArchive(
          portal.portal,
          rollupSetup.context.aztecNode,
          initiation.receipt.txHash,
        ),
        relayerPayload: encodeExecutorRelayerPayload({ tipRecipient: EthAddress.ZERO }),
      });

      // The recovery account signs the digest with personal_sign, and anyone sends recover.
      const block = await l1Client.getBlock();
      const deadline = block.timestamp + RECOVERY_WINDOW;
      const recipient = RECOVERY_RECIPIENT.toString() as Address;
      const digest = stablecoinWithdrawalRecoveryDigest({
        executor: executor.address.toString(),
        chainId: BigInt(l1Client.chain.id),
        withdrawalId: args.withdrawalId,
        recipient,
        deadline,
      });
      const signature = await recoveryAccount.signMessage({ message: { raw: digest } });
      const recoverTx = await l1Client.sendTransaction({
        to: executor.address.toString(),
        data: encodeStablecoinWithdrawalRecover({
          args,
          recoverySalt: recoverySalt.toString(),
          account: recoveryAccount.address,
          signature,
          recipient,
          deadline,
        }),
      });
      await waitForL1(l1Client, recoverTx);

      expect(await portal.getPublicTokenBalance(RECOVERY_RECIPIENT)).toBe(AMOUNT - PROVER_TIP - executor.fee);
    },
    TIMEOUT,
  );
});
