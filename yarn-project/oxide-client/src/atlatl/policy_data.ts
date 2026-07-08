import type { EthAddress } from '@aztec/foundation/eth-address';

import { type Hex, encodeAbiParameters } from 'viem';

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

/** ABI shape of `IOxidePortal.OxidePortalRefundFrozenNotesPolicyData`. */
const REFUND_FROZEN_NOTES_POLICY_DATA_ABI = [
  {
    type: 'tuple',
    components: [
      { name: 'recipient', type: 'address' },
      { name: 'recipientAmount', type: 'uint256' },
      { name: 'frozenNoteCount', type: 'uint256' },
    ],
  },
] as const;

/** ABI shape of `IOxidePortal.OxidePortalProverClaimPolicyData`. */
const PROVER_CLAIM_POLICY_DATA_ABI = [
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

export function encodeRefundFrozenNotesPolicyData(
  recipient: EthAddress,
  recipientAmount: bigint,
  frozenNoteCount: number,
): Hex {
  return encodeAbiParameters(REFUND_FROZEN_NOTES_POLICY_DATA_ABI, [
    { recipient: recipient.toString(), recipientAmount, frozenNoteCount: BigInt(frozenNoteCount) },
  ]);
}

export function encodeProverClaimPolicyData(recipient: EthAddress, recipientAmount: bigint): Hex {
  return encodeAbiParameters(PROVER_CLAIM_POLICY_DATA_ABI, [{ recipient: recipient.toString(), recipientAmount }]);
}
