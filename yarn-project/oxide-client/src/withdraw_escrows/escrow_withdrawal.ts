import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { EthAddress } from '@aztec/foundation/eth-address';

import { predictEscrowAddressLocally } from '@oxide/l1-contracts/escrow.js';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import type { Hex } from 'viem';

import { type L1OperationBroadcaster, broadcastL1Operation } from '../broadcaster_calls.js';
import type { Operation } from '../l2_operations.js';

/** What every withdrawal into a counterfactual escrow needs. */
export interface EscrowWithdrawalArgs {
  broadcaster: L1OperationBroadcaster;
  dai: EthAddress;
  from: AztecAddress;
  /** PlainWithdrawalExecutor the withdrawal settles into. It pays the tip and forwards the rest to the escrow. */
  plainWithdrawalExecutor: EthAddress;
  amount: bigint;
  /** DAI the executor pays the relayer that finalizes the withdrawal on L1. */
  withdrawalRelayerTip: bigint;
  proverTip: bigint;
  /** Signs the escrow's recovery: ERC-1271 if it has code, else an EOA `personal_sign`. */
  recoveryAccount: EthAddress;
  /** DAI the escrow pays the relayer that calls `deployAndExecute`. */
  relayerTip: bigint;
  /** Fresh randomness if omitted. Give it when you derive `recoverySalt` from it. Never reuse it. */
  nonce?: Hex;
  /**
   * Secret that hides `recoveryAccount` in the escrow address. Give it when the wallet derives it from its own secret
   * and `nonce`, so that a wallet restored from its seed can recover the escrow, as it recovers a SIPA from its shared
   * secret. If you do not give it, the build uses fresh randomness. Do not use one salt for two withdrawals.
   */
  recoverySalt?: Fr;
}

export type EscrowWithdrawal<TEscrowArgs> = {
  /** The counterfactual escrow the withdrawal pays into. */
  escrow: EthAddress;
  /** The values the escrow address commits to. They rebuild the factory call if the broadcast must be sent again. */
  escrowArgs: TEscrowArgs;
  /** The nonce that makes the escrow address unique and unlinkable per withdrawal. */
  nonce: Hex;
  /** Recovery needs it, and nothing on chain reveals it. */
  recoverySalt: Fr;
  /** Pass in `submit`'s `operations`: the withdrawal, addressed to the escrow. */
  operation: Operation;
  /** For `broadcastL1OperationPair` with the withdrawal's own L1 operation. */
  l1Operation: BroadcastL1Operation;
  /** Pass in `submit`'s `teeUnsignedInteractions`: the L1 operation broadcast that executes the escrow. */
  broadcast: ContractFunctionInteraction;
};

type EscrowDeployment<TEscrowArgs> = {
  escrowArgs: TEscrowArgs;
  encodedArgs: Hex;
  deployCalldata: Hex;
};

export type EscrowFundingArgs = Pick<
  EscrowWithdrawalArgs,
  'amount' | 'withdrawalRelayerTip' | 'proverTip' | 'relayerTip'
>;

/** The DAI the withdrawal leaves at the escrow. Throws if `relayerTip` is not below it. */
export function checkedEscrowFunding(args: EscrowFundingArgs): bigint {
  // The factory only executes above the tip, so a tip at or above the funding would leave the operation deferring.
  const funding = args.amount - args.withdrawalRelayerTip - args.proverTip;
  if (args.relayerTip >= funding) {
    throw new Error(
      `relayerTip (${args.relayerTip}) must be below the escrow funding of ` +
        `amount - withdrawalRelayerTip - proverTip (${funding})`,
    );
  }
  return funding;
}

/** Builds the withdrawal to the escrow that `escrowFor` returns, and the L1 operation that executes it. */
export function buildEscrowWithdrawal<TEscrowArgs>(
  escrowFor: (escrow: { nonce: Hex; recoveryCommitment: Hex }) => EscrowDeployment<TEscrowArgs>,
  { args, factory }: { args: EscrowWithdrawalArgs; factory: EthAddress },
): EscrowWithdrawal<TEscrowArgs> {
  const { nonce = Fr.random().toString(), recoverySalt = Fr.random() } = args;

  checkedEscrowFunding(args);

  const recoveryCommitment = deriveRecoveryCommitment(recoverySalt, args.recoveryAccount).toString();
  const { escrowArgs, encodedArgs, deployCalldata } = escrowFor({ nonce, recoveryCommitment });
  const escrow = EthAddress.fromString(predictEscrowAddressLocally(factory.toString(), encodedArgs));

  const operation: Operation = {
    kind: 'withdraw',
    from: args.from,
    executor: args.plainWithdrawalExecutor,
    userPayload: encodePlainWithdrawalPayload({ recipient: escrow, relayerTip: args.withdrawalRelayerTip }),
    amount: args.amount,
    proverTip: args.proverTip,
  };
  const l1Operation: BroadcastL1Operation = {
    target: factory,
    payoutToken: args.dai,
    calldata: Buffer.from(deployCalldata.slice(2), 'hex'),
    condition: L1OperationCondition.balance(args.dai, escrow),
  };
  const broadcast = broadcastL1Operation(args.broadcaster, l1Operation);

  return { escrow, escrowArgs, nonce, recoverySalt, operation, l1Operation, broadcast };
}
