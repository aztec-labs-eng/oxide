import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { THREE_POOL_SWAP_MAX_SLIPPAGE_BPS } from '@oxide/l1-contracts/deposit_tokens.js';
import { predictEscrowAddressLocally } from '@oxide/l1-contracts/escrow.js';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { plainWithdrawalNetAmount } from '@oxide/oxide-lib/plain_withdrawal_executor.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import type { Hex } from 'viem';

import { type L1OperationBroadcaster, broadcastL1Operation } from '../broadcaster_calls.js';
import { type WithdrawalExecutor, buildPlainWithdrawal } from '../executors/plain_withdrawal_executor.js';
import type { WithdrawOperation } from '../l2_operations.js';

/** What every withdrawal into a counterfactual escrow needs. */
export interface EscrowWithdrawalArgs {
  broadcaster: L1OperationBroadcaster;
  dai: EthAddress;
  from: AztecAddress;
  /**
   * PlainWithdrawalExecutor that the finalized withdrawal pays. It pays the fee and the tip, and forwards the rest to
   * the escrow.
   */
  plainWithdrawalExecutor: WithdrawalExecutor;
  amount: bigint;
  /** DAI the executor pays the relayer that finalizes the withdrawal on L1. */
  withdrawalRelayerTip: bigint;
  proverTip: bigint;
  /** Signs the escrow's recovery: ERC-1271 if it has code, else an EOA `personal_sign`. */
  recoveryAccount: EthAddress;
  /** DAI the escrow pays the relayer that calls `deployAndExecute`. */
  relayerTip: bigint;
  /** The portal that releases the withdrawal. A relayer finalizes the withdrawal from its request, and so funds the escrow. */
  portal: EthAddress;
  /**
   * The withdrawal subsidy that `plainWithdrawalExecutor` created. When it is given, the finalization request targets
   * it, so the subsidy pays the gas of the relayer that finalizes the withdrawal.
   */
  withdrawalSubsidy?: EthAddress;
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
  operation: WithdrawOperation;
  /** The L1 operation that executes the escrow. `broadcast` broadcasts it. */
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
  'amount' | 'withdrawalRelayerTip' | 'proverTip' | 'relayerTip' | 'plainWithdrawalExecutor'
>;

/** The DAI the withdrawal leaves at the escrow. Throws if `relayerTip` is not below it. */
export function checkedEscrowFunding(args: EscrowFundingArgs): bigint {
  // The factory only executes above the tip, so a tip at or above the funding would leave the operation deferring.
  const netAmount = plainWithdrawalNetAmount(args.amount, args.proverTip, args.plainWithdrawalExecutor.fee);
  const funding = netAmount - args.withdrawalRelayerTip;
  if (args.relayerTip >= funding) {
    throw new Error(
      `relayerTip (${args.relayerTip}) must be below the escrow funding of ` +
        `amount - proverTip - withdrawalFee - withdrawalRelayerTip (${funding})`,
    );
  }
  return funding;
}

/** USDC and USDT have 6 decimals. */
const DAI_TO_STABLECOIN_SCALE = 10n ** 12n;
const BPS_DENOMINATOR = 10_000n;

/** The USDC or USDT that the escrow's 3pool swap pays at a 1:1 rate. */
export function swappedAtPeg(args: EscrowFundingArgs): bigint {
  return (checkedEscrowFunding(args) - args.relayerTip) / DAI_TO_STABLECOIN_SCALE;
}

/** The USDC or USDT that the escrow's 3pool swap pays at the swap floor. */
export function swappedAtFloor(args: EscrowFundingArgs): bigint {
  const afterTip = checkedEscrowFunding(args) - args.relayerTip;
  return (afterTip * (BPS_DENOMINATOR - THREE_POOL_SWAP_MAX_SLIPPAGE_BPS)) / BPS_DENOMINATOR / DAI_TO_STABLECOIN_SCALE;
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

  const operation = buildPlainWithdrawal({
    from: args.from,
    executor: args.plainWithdrawalExecutor,
    recipient: escrow,
    relayerTip: args.withdrawalRelayerTip,
    amount: args.amount,
    proverTip: args.proverTip,
    finalizationRequestBroadcastParams: {
      broadcaster: args.broadcaster,
      portal: args.portal,
      withdrawalSubsidy: args.withdrawalSubsidy,
      payoutToken: args.dai,
    },
  });
  const l1Operation: BroadcastL1Operation = {
    target: factory,
    payoutToken: args.dai,
    calldata: Buffer.from(deployCalldata.slice(2), 'hex'),
    condition: L1OperationCondition.balance(args.dai, escrow),
  };
  const broadcast = broadcastL1Operation(args.broadcaster, l1Operation);

  return { escrow, escrowArgs, nonce, recoverySalt, operation, l1Operation, broadcast };
}
