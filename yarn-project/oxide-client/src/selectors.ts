// OxidePortal operation selectors and per-op policy decoding.
import { OxidePortalAbi } from '@oxide/l1-contracts';

import { type Abi, type AbiFunction, type Hex, decodeAbiParameters, getAbiItem, toFunctionSelector } from 'viem';

export function selector(name: string): Hex {
  return toFunctionSelector(getAbiItem({ abi: OxidePortalAbi as Abi, name }) as AbiFunction);
}

export const WITHDRAW_SELECTOR = selector('withdraw');
export const REFUND_WITHDRAWAL_SELECTOR = selector('refundWithdrawal');
export const REFUND_FROZEN_NOTES_SELECTOR = selector('refundFrozenNotes');
export const REFUND_FROZEN_DEPOSIT_SELECTOR = selector('refundFrozenDeposit');
export const REFUND_UNPROCESSED_DEPOSIT_SELECTOR = selector('refundUnprocessedDeposit');

const WITHDRAW_POLICY = [
  { type: 'address', name: 'recipient' },
  { type: 'uint256', name: 'recipientAmount' },
] as const;
const FROZEN_NOTES_POLICY = [...WITHDRAW_POLICY, { type: 'uint256', name: 'frozenNoteCount' }] as const;

export function decodePolicy(
  operationSelector: Hex,
  policyData: Hex,
): { recipient: Hex; recipientAmount: bigint; frozenNoteCount: bigint } {
  if (operationSelector === REFUND_FROZEN_NOTES_SELECTOR) {
    const [p] = decodeAbiParameters([{ type: 'tuple', components: FROZEN_NOTES_POLICY }], policyData);
    return { recipient: p.recipient, recipientAmount: p.recipientAmount, frozenNoteCount: p.frozenNoteCount };
  }
  const [p] = decodeAbiParameters([{ type: 'tuple', components: WITHDRAW_POLICY }], policyData);
  return { recipient: p.recipient, recipientAmount: p.recipientAmount, frozenNoteCount: 0n };
}

/** Selector → model-key suffix. */
export const PROCESSOR_SELECTORS: [Hex, string][] = [
  [WITHDRAW_SELECTOR, 'withdraw'],
  [REFUND_WITHDRAWAL_SELECTOR, 'refundWithdrawal'],
  [REFUND_FROZEN_NOTES_SELECTOR, 'refundFrozenNotes'],
  [REFUND_FROZEN_DEPOSIT_SELECTOR, 'refundFrozenDeposit'],
  [REFUND_UNPROCESSED_DEPOSIT_SELECTOR, 'refundUnprocessedDeposit'],
];
export const PROVER_SELECTORS: [Hex, string][] = [
  [WITHDRAW_SELECTOR, 'proverWithdraw'],
  [REFUND_WITHDRAWAL_SELECTOR, 'proverRefundWithdrawal'],
];
