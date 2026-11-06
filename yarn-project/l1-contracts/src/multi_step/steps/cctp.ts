import { type Address, type Hex, encodePacked, pad, stringToHex, zeroHash } from 'viem';

import { CctpAdapterAbi } from '../../artifacts.js';
import type { CctpFinality } from '../../cctp_bridge_on_withdraw.js';
import { adapterSteps } from './step.js';

export type CctpConfig<Usdc extends Address = Address> = { address: Address; usdc: Usdc };

export type CctpDeposit = {
  destinationDomain: number;
  recipient: Address;
  /** In USDC units. */
  maxFee: bigint;
  minFinalityThreshold: CctpFinality;
};

/** `hook.target` gets the USDC and alone can receive the message, so it runs `hook.calldata`. */
export type CctpDepositWithHook = Omit<CctpDeposit, 'recipient'> & {
  hook: { target: Address; calldata: Hex };
};

export function cctpSteps<Usdc extends Address>(c: CctpConfig<Usdc>) {
  const define = adapterSteps(c.address, CctpAdapterAbi);
  return {
    ...c,
    /** Burns, and the USDC mints once someone relays Circle's attestation to the destination, so `recipient` claims it. */
    deposit(p: CctpDeposit) {
      return define.noPayout({
        fn: 'cctpDeposit',
        in: c.usdc,
        args: s => [s.amount, p.destinationDomain, mintRecipient(p), p.maxFee, p.minFinalityThreshold] as const,
      });
    },

    /** Burns like `deposit`, and Circle's Forwarding Service mints to `recipient`, for the forward fee in `maxFee`. */
    forward(p: CctpDeposit) {
      return hookedDeposit(define, c.usdc, {
        ...p,
        mintRecipient: mintRecipient(p),
        destinationCaller: zeroHash,
        hookData: FORWARD_HOOK,
      });
    },

    depositWithHook(p: CctpDepositWithHook) {
      const target = pad(p.hook.target, { size: 32 });
      return hookedDeposit(define, c.usdc, {
        ...p,
        mintRecipient: target,
        destinationCaller: target,
        hookData: p.hook.calldata,
      });
    },
  };
}

/** The hook data of a direct forward, as `CCTPBridgeEscrow` encodes it: the magic, the hook version and no data. */
const FORWARD_HOOK = encodePacked(['bytes24', 'uint32', 'uint32'], [stringToHex('cctp-forward', { size: 24 }), 0, 0]);

function hookedDeposit<Usdc extends Address>(
  define: ReturnType<typeof adapterSteps<typeof CctpAdapterAbi>>,
  usdc: Usdc,
  p: Omit<CctpDeposit, 'recipient'> & { mintRecipient: Hex; destinationCaller: Hex; hookData: Hex },
) {
  return define.noPayout({
    fn: 'cctpDepositWithHook',
    in: usdc,
    args: s =>
      [
        s.amount,
        p.destinationDomain,
        p.mintRecipient,
        p.destinationCaller,
        p.maxFee,
        p.minFinalityThreshold,
        p.hookData,
      ] as const,
  });
}

// CCTP addresses are 32 bytes, left-padded.
function mintRecipient(p: Pick<CctpDeposit, 'recipient'>) {
  return pad(p.recipient, { size: 32 });
}
