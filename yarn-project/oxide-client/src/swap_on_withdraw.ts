import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  type SwapEscrowArgs,
  type SwapRoute,
  encodeSwapEscrowDeploy,
  predictSwapEscrowAddressLocally,
} from '@oxide/l1-contracts';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import type { Hex } from 'viem';

import { type L1OperationBroadcaster, broadcastL1Operation } from './broadcaster_calls.js';
import type { Operation } from './l2_operations.js';

export interface SwapOnWithdrawArgs {
  broadcaster: L1OperationBroadcaster;
  swapEscrowFactory: EthAddress;
  /** The withdrawn L1 token — the escrow's swap input and the relayer's payout token. */
  dai: EthAddress;
  from: AztecAddress;
  /** PlainWithdrawalExecutor the withdrawal settles into; it pays the tip and forwards the rest to the escrow. */
  plainWithdrawalExecutor: EthAddress;
  amount: bigint;
  /** DAI the executor pays the relayer that finalizes the withdrawal on L1. */
  withdrawalRelayerTip: bigint;
  proverTip: bigint;
  route: SwapRoute;
  /** Final L1 recipient of the swap output (must accept ETH on the ETH route). */
  l1Recipient: EthAddress;
  /**
   * Oxide account that signs the recovery of funds the route cannot deliver: ERC-1271, so a passkey once the account
   * has an R1 key.
   */
  recoveryAccount: EthAddress;
  /** DAI the escrow pays whoever completes the swap; the relayer's incentive to call `deployAndExecute`. */
  relayerTip: bigint;
}

export interface SwapOnWithdraw {
  /** The counterfactual escrow the withdrawal pays into. */
  escrow: EthAddress;
  /** Fresh wallet randomness that makes the escrow address unique and unlinkable per withdrawal. */
  nonce: Hex;
  /**
   * Fresh wallet secret that blinds `recoveryAccount` in the escrow address. Keep it with `nonce`: recovery needs it,
   * and nothing on chain reveals it.
   */
  recoverySalt: Fr;
  /** Pass in `submit`'s `operations`: the withdrawal, addressed to the escrow. */
  operation: Operation;
  /** Pass in `submit`'s `teeUnsignedInteractions`: the L1 operation broadcast completing the swap. */
  broadcast: ContractFunctionInteraction;
}

/**
 * Build the two halves of a swap-on-withdraw so they ride one L2 tx: a withdrawal to the counterfactual
 * `SwapEscrow` address committed to `(route, l1Recipient, recoveryCommitment, relayerTip, nonce)`, and an L1 operation
 * broadcast telling the permissionless `SwapEscrowFactory` to deploy that escrow and run the swap once the withdrawal
 * lands.
 */
export function buildSwapOnWithdraw(args: SwapOnWithdrawArgs): SwapOnWithdraw {
  const {
    broadcaster,
    swapEscrowFactory,
    dai,
    from,
    plainWithdrawalExecutor,
    amount,
    withdrawalRelayerTip,
    proverTip,
    route,
    l1Recipient,
    recoveryAccount,
    relayerTip,
  } = args;

  // The escrow receives at most `amount - withdrawalRelayerTip - proverTip`; the factory only executes once that
  // balance covers the tip and buys the swap something, so a tip at or above the funding would leave the operation
  // deferring forever.
  const escrowFunding = amount - withdrawalRelayerTip - proverTip;
  if (relayerTip >= escrowFunding) {
    throw new Error(
      `buildSwapOnWithdraw: relayerTip (${relayerTip}) must be below the escrow funding of ` +
        `amount - withdrawalRelayerTip - proverTip (${escrowFunding})`,
    );
  }

  const nonce = Fr.random().toString();
  const recoverySalt = Fr.random();
  const escrowArgs: SwapEscrowArgs = {
    route,
    recipient: l1Recipient.toString(),
    recoveryCommitment: deriveRecoveryCommitment(recoverySalt, recoveryAccount).toString(),
    relayerTip,
    nonce,
  };
  const escrow = EthAddress.fromString(predictSwapEscrowAddressLocally(swapEscrowFactory.toString(), escrowArgs));

  const operation: Operation = {
    kind: 'withdraw',
    from,
    executor: plainWithdrawalExecutor,
    userPayload: encodePlainWithdrawalPayload({ recipient: escrow, relayerTip: withdrawalRelayerTip }),
    amount,
    proverTip,
  };
  const broadcast = broadcastL1Operation(broadcaster, {
    target: swapEscrowFactory,
    payoutToken: dai,
    calldata: Buffer.from(encodeSwapEscrowDeploy(escrowArgs).slice(2), 'hex'),
    condition: L1OperationCondition.balance(dai, escrow),
  });

  return { escrow, nonce, recoverySalt, operation, broadcast };
}
