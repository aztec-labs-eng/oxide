import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { OutboxWithdrawal } from '@oxide/oxide-lib/types.js';

import {
  type AbiFunction,
  type Hex,
  decodeAbiParameters,
  encodeAbiParameters,
  getAbiItem,
  toFunctionSelector,
} from 'viem';

import { OxidePortalAbi } from './artifacts.js';

const WITHDRAW_ABI_ITEM = getAbiItem({ abi: OxidePortalAbi, name: 'withdraw' });

export const WITHDRAW_SELECTOR = toFunctionSelector(WITHDRAW_ABI_ITEM as AbiFunction);

/** ABI shape of `IOxidePortal.OxidePortalWithdrawPolicyData`. */
const WITHDRAW_POLICY_DATA_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'recipient', type: 'address' },
      { name: 'recipientAmount', type: 'uint256' },
    ],
  },
] as const;

export function encodeWithdrawPolicyData(recipient: EthAddress, recipientAmount: bigint): Hex {
  return encodeAbiParameters(WITHDRAW_POLICY_DATA_ABI, [{ recipient: recipient.toString(), recipientAmount }]);
}

/** Everything `OxidePortal.withdraw` takes: the withdrawal content plus the proof that it is consumable. */
export interface WithdrawCall {
  content: OutboxWithdrawal;
  epochNumber: bigint;
  numCheckpointsInEpoch: bigint;
  leafIndex: bigint;
  path: Fr[];
  checkpointNumber: bigint;
  /** 32 bytes. */
  withdrawalId: Hex;
  teeSignature: Hex;
}

export function encodeWithdrawCall(call: WithdrawCall): Hex {
  const args = {
    content: {
      recipient: call.content.l1Recipient.toString() as Hex,
      amount: call.content.amount,
      processorTip: call.content.processorTip,
      proverTip: call.content.proverTip,
      randomness: call.content.randomness.toBigInt(),
    },
    epochNumber: call.epochNumber,
    numCheckpointsInEpoch: call.numCheckpointsInEpoch,
    leafIndex: call.leafIndex,
    path: call.path.map(p => p.toString() as Hex),
    checkpointNumber: call.checkpointNumber,
    withdrawalId: call.withdrawalId,
    teeSignature: call.teeSignature,
  };
  return (WITHDRAW_SELECTOR + encodeAbiParameters(WITHDRAW_ABI_ITEM.inputs, [args]).slice(2)) as Hex;
}

/** Inverse of {@link encodeWithdrawCall}. Throws unless `calldata` is a `withdraw` call. */
export function decodeWithdrawCall(calldata: Hex): WithdrawCall {
  const selector = calldata.slice(0, 10).toLowerCase();
  if (selector !== WITHDRAW_SELECTOR.toLowerCase()) {
    throw new Error(`Expected an OxidePortal.withdraw call (${WITHDRAW_SELECTOR}), got ${selector}`);
  }
  const [args] = decodeAbiParameters(WITHDRAW_ABI_ITEM.inputs, `0x${calldata.slice(10)}`);
  return {
    content: {
      l1Recipient: EthAddress.fromString(args.content.recipient),
      amount: args.content.amount,
      processorTip: args.content.processorTip,
      proverTip: args.content.proverTip,
      randomness: new Fr(args.content.randomness),
    },
    epochNumber: args.epochNumber,
    numCheckpointsInEpoch: args.numCheckpointsInEpoch,
    leafIndex: args.leafIndex,
    path: args.path.map(p => Fr.fromString(p)),
    checkpointNumber: args.checkpointNumber,
    withdrawalId: args.withdrawalId,
    teeSignature: args.teeSignature,
  };
}
