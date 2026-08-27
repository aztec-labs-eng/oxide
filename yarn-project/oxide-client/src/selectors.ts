import { OxidePortalAbi } from '@oxide/l1-contracts/artifacts.js';

import { type Abi, type AbiFunction, type Hex, getAbiItem, toFunctionSelector } from 'viem';

export function selector(name: string): Hex {
  return toFunctionSelector(getAbiItem({ abi: OxidePortalAbi as Abi, name }) as AbiFunction);
}

export const WITHDRAW_SELECTOR = selector('withdraw');
export const REFUND_FROZEN_NOTES_SELECTOR = selector('refundFrozenNotes');
export const REFUND_FROZEN_DEPOSIT_SELECTOR = selector('refundFrozenDeposit');
export const REFUND_UNPROCESSED_DEPOSIT_SELECTOR = selector('refundUnprocessedDeposit');
