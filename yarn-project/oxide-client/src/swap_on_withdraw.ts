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
import type { L1OperationBroadcaster } from '@oxide/oxide-lib/l1_operation_calldata.js';

import type { Hex } from 'viem';

import { broadcastL1Operation } from './broadcaster_calls.js';
import type { Operation } from './l2_operations.js';

export interface SwapOnWithdrawArgs {
  broadcaster: L1OperationBroadcaster;
  swapEscrowFactory: EthAddress;
  /** The withdrawn L1 token — the escrow's swap input and the relayer's payout token. */
  dai: EthAddress;
  from: AztecAddress;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  route: SwapRoute;
  /** Final L1 recipient of the swap output (must accept ETH on the ETH route). */
  l1Recipient: EthAddress;
  /**
   * Signs the escrow's `recoverERC20` / `recoverETH` for funds the route cannot deliver (a persistent minOut
   * miss, or an ETH recipient that rejects ETH). Committed in the escrow address; must be nonzero.
   */
  recoveryAddress: EthAddress;
  /** DAI the escrow pays whoever completes the swap; the relayer's incentive to call `deploy`. */
  relayerTip: bigint;
}

export interface SwapOnWithdraw {
  /** The counterfactual escrow the withdrawal pays into. */
  escrow: EthAddress;
  /** Fresh wallet randomness that makes the escrow address unique and unlinkable per withdrawal. */
  nonce: Hex;
  /** Pass in `submit`'s `operations`: the withdrawal, addressed to the escrow. */
  operation: Operation;
  /** Pass in `submit`'s `teeUnsignedInteractions`: the L1 operation broadcast completing the swap. */
  broadcast: ContractFunctionInteraction;
}

/**
 * Build the two halves of a swap-on-withdraw so they ride one L2 tx: a withdrawal to the counterfactual
 * `SwapEscrow` address committed to `(route, l1Recipient, recoveryAddress, relayerTip, nonce)`, and an L1 operation
 * broadcast telling the permissionless `SwapEscrowFactory` to deploy that escrow and run the swap once the withdrawal
 * lands.
 */
export function buildSwapOnWithdraw(args: SwapOnWithdrawArgs): SwapOnWithdraw {
  const {
    broadcaster,
    swapEscrowFactory,
    dai,
    from,
    amount,
    processorTip,
    proverTip,
    route,
    l1Recipient,
    recoveryAddress,
    relayerTip,
  } = args;

  // A zero recovery address has no key, so funds the route cannot deliver would be stuck at the escrow.
  if (recoveryAddress.isZero()) {
    throw new Error('buildSwapOnWithdraw: recoveryAddress must be nonzero');
  }

  // The escrow receives `amount - processorTip - proverTip`; the factory only executes once that balance covers
  // the tip and buys the swap something, so a tip at or above the funding would leave the operation deferring
  // forever.
  const escrowFunding = amount - processorTip - proverTip;
  if (relayerTip >= escrowFunding) {
    throw new Error(
      `buildSwapOnWithdraw: relayerTip (${relayerTip}) must be below the escrow funding of ` +
        `amount - processorTip - proverTip (${escrowFunding})`,
    );
  }

  const nonce = Fr.random().toString();
  const escrowArgs: SwapEscrowArgs = {
    route,
    recipient: l1Recipient.toString(),
    recoveryAddress: recoveryAddress.toString(),
    relayerTip,
    nonce,
  };
  const escrow = EthAddress.fromString(predictSwapEscrowAddressLocally(swapEscrowFactory.toString(), escrowArgs));

  const operation: Operation = { kind: 'withdraw', from, l1Recipient: escrow, amount, processorTip, proverTip };
  const broadcast = broadcastL1Operation(
    broadcaster,
    swapEscrowFactory,
    dai,
    Buffer.from(encodeSwapEscrowDeploy(escrowArgs).slice(2), 'hex'),
  );

  return { escrow, nonce, operation, broadcast };
}
