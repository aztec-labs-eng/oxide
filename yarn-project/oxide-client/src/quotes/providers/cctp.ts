import { CctpFinality } from '@oxide/l1-contracts/cctp_bridge_on_withdraw.js';
import type { NO_TOKEN, Step, cctpSteps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, isAddressEqual } from 'viem';

import { nowSeconds } from '../api.js';
import {
  type BridgeProvider,
  type BridgeRequest,
  type BridgeUser,
  type Destination,
  type Quote,
  QuoteError,
} from '../types.js';
import { type CctpApiOptions, cctpMaxFee, fetchCctpFees } from './cctp_api.js';

/** With its native USDC. */
export type CctpDestination = {
  chainId: number;
  domain: number;
  usdc: Address;
};

export type CctpProviderConfig<Usdc extends Address> = {
  destinations: readonly CctpDestination[];
  steps: ReturnType<typeof cctpSteps<Usdc>>;
  api?: CctpApiOptions;
};

/** `token` is the adapter's USDC and `destination.token` the chain's, else the quote is `undefined`. */
export type CctpRequest = BridgeRequest & {
  /** Default `CctpFinality.Fast`. */
  finality?: CctpFinality;
};

export type CctpQuote = Quote & {
  token: Address;
  destination: Destination;
  destinationDomain: number;
  finality: CctpFinality;
  /** The `maxFee` of the burn, in USDC units. */
  fee: bigint;
};

/** The EVM chains Circle forwards to. */
export const MAINNET_CCTP_DESTINATIONS: readonly CctpDestination[] = [
  { chainId: 42_161, domain: 3, usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' },
  { chainId: 5_042, domain: 26, usdc: '0x3600000000000000000000000000000000000000' },
  { chainId: 43_114, domain: 1, usdc: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E' },
  { chainId: 8_453, domain: 6, usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  { chainId: 999, domain: 19, usdc: '0xb88339CB7199b77E23DB6E890353E22632Ba630f' },
  { chainId: 57_073, domain: 21, usdc: '0x2D270e6886d130D724215A266106e6832161EAEd' },
  { chainId: 59_144, domain: 11, usdc: '0x176211869cA2b568f2A7D4EE941E073a821EE1ff' },
  { chainId: 143, domain: 15, usdc: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603' },
  { chainId: 10, domain: 2, usdc: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85' },
  { chainId: 137, domain: 7, usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359' },
  { chainId: 130, domain: 10, usdc: '0x078D782b760474a361dDA0AF3839290b0EF57AD6' },
  { chainId: 480, domain: 14, usdc: '0x79A02482A880bCE3F13e09Da970dC34db4CD24d1' },
];

/** Bounded at `expectedOut`. See "Bounds" in `quotes/README.md`. */
export function cctp<Usdc extends Address>(c: CctpProviderConfig<Usdc>) {
  const provider = {
    /** `undefined` when the config cannot serve the request. */
    async quote(r: CctpRequest): Promise<CctpQuote | undefined> {
      if (!isAddressEqual(r.token, c.steps.usdc)) {
        return undefined;
      }
      const destination = c.destinations.find(
        d => d.chainId === r.destination.chainId && isAddressEqual(d.usdc, r.destination.token),
      );
      if (!destination) {
        return undefined;
      }
      const finality = r.finality ?? CctpFinality.Fast;
      const finalityThreshold: number = finality;
      const fees = await fetchCctpFees({ domain: destination.domain }, c.api);
      const fee = fees.find(entry => entry.finalityThreshold === finalityThreshold);
      if (!fee) {
        throw new QuoteError('config', `CCTP fees have no entry at finality ${finality}`);
      }
      const maxFee = cctpMaxFee(fee, r.amount);
      if (r.amount <= maxFee) {
        throw new QuoteError('amount', `The CCTP fee (${maxFee}) takes the whole burn (${r.amount})`);
      }
      const expectedOut = r.amount - maxFee;
      return {
        token: r.token,
        destination: r.destination,
        destinationDomain: destination.domain,
        finality,
        fee: maxFee,
        amount: r.amount,
        expectedOut,
        minOut: expectedOut,
        quotedAt: nowSeconds(),
      };
    },

    /** Circle forwards the USDC to `recipient`. Every transfer arrives, so `refundTo` is unused. */
    step(q: CctpQuote, user: BridgeUser): Step<Usdc, NO_TOKEN> {
      return c.steps.forward({
        destinationDomain: q.destinationDomain,
        recipient: user.recipient,
        maxFee: q.fee,
        minFinalityThreshold: q.finality,
      });
    },
  } satisfies BridgeProvider<CctpRequest, CctpQuote>;
  return provider;
}
