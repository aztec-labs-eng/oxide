import { type Address, type Hex, encodeFunctionData } from 'viem';

import { SIPAAbi } from './artifacts.js';

/** Inputs for `SIPA.sweep(token, relayer, subsidyManager)`. */
export interface SweepArgs {
  token: Address;
  /** Address credited the pool's tip. */
  relayer: Address;
  subsidyManager: Address;
}

/** `SIPA.sweep(...)` calldata that drains the SIPA's token balance into the pool. */
export function encodeSweep(args: SweepArgs): Hex {
  return encodeFunctionData({
    abi: SIPAAbi,
    functionName: 'sweep',
    args: [args.token, args.relayer, args.subsidyManager],
  });
}
