import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import { fakeBroadcaster } from '@oxide/oxide-client/withdraw_escrows/test_helpers.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { decodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal_executor.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { describe, expect, it } from '@jest/globals';

import {
  PositionDirection,
  encodePositionEscrowDeploy,
  predictPositionEscrowAddressLocally,
} from './position_escrow.js';
import { type PositionEscrowWithdrawalArgs, buildPositionEscrowWithdrawal } from './withdraw_escrow.js';

async function positionArgs(direction: PositionDirection): Promise<PositionEscrowWithdrawalArgs> {
  return {
    broadcaster: fakeBroadcaster(),
    positionEscrowFactory: EthAddress.random(),
    direction,
    mainAsset: EthAddress.random(),
    vault: EthAddress.random(),
    from: await AztecAddress.random(),
    withdrawalExecutor: { address: EthAddress.random(), fee: 7n },
    amount: 1_000n,
    withdrawalRelayerTip: 10n,
    proverTip: 0n,
    recipientCommitment: Fr.random().toString(),
    recoveryAccount: EthAddress.random(),
    relayerTip: 20n,
    portal: EthAddress.random(),
  };
}

describe('buildPositionEscrowWithdrawal', () => {
  it('commits the escrow to the direction, the deposit it makes and the recovery salt', async () => {
    const args = await positionArgs(PositionDirection.In);
    const nonce = Fr.random().toString();
    const recoverySalt = Fr.random();

    const position = buildPositionEscrowWithdrawal({ ...args, nonce, recoverySalt });

    expect(position.escrowArgs).toEqual({
      direction: PositionDirection.In,
      recipientCommitment: args.recipientCommitment,
      recoveryCommitment: deriveRecoveryCommitment(recoverySalt, args.recoveryAccount).toString(),
      relayerTip: args.relayerTip,
      nonce,
    });
    expect(position.escrow).toEqual(
      EthAddress.fromString(
        predictPositionEscrowAddressLocally(args.positionEscrowFactory.toString(), position.escrowArgs),
      ),
    );
  });

  it.each([
    [PositionDirection.In, 'mainAsset'],
    [PositionDirection.Out, 'vault'],
  ] as const)('withdraws to the escrow and waits for its funding asset (direction %s)', async (direction, funding) => {
    const args = await positionArgs(direction);

    const { escrow, escrowArgs, operation, l1Operation } = buildPositionEscrowWithdrawal(args);

    if (operation.kind !== 'withdraw') {
      throw new Error('expected a withdraw operation');
    }
    expect(operation.executor.equals(args.withdrawalExecutor.address)).toBe(true);
    const payload = decodePlainWithdrawalPayload(operation.userPayload);
    expect(payload.recipient.equals(escrow)).toBe(true);
    expect(payload.relayerTip).toBe(args.withdrawalRelayerTip);
    expect(l1Operation.target.equals(args.positionEscrowFactory)).toBe(true);
    expect(l1Operation.calldata).toEqual(Buffer.from(encodePositionEscrowDeploy(escrowArgs).slice(2), 'hex'));
    expect(l1Operation.payoutToken.equals(args[funding])).toBe(true);
    expect(l1Operation.condition).toEqual(L1OperationCondition.balance(args[funding], escrow));
  });
});
