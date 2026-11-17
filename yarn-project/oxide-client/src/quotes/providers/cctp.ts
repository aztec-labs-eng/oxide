import { CctpFinality } from '@oxide/l1-contracts/cctp_bridge_on_withdraw.js';
import type { NO_TOKEN, Step, cctpSteps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, isAddressEqual } from 'viem';

import type { BridgeProvider, BridgeRequest, BridgeStepOptions, Quote } from '../types.js';
import { type CctpApiOptions, cctpMaxFee, fetchCctpFees } from './cctp_api.js';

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

export type CctpRequest = BridgeRequest & {
  finality?: CctpFinality;
};

export type CctpQuote = Quote & {
  token: Address;
  destination: BridgeRequest['destination'];
  destinationDomain: number;
  finality: CctpFinality;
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

export function cctp<Usdc extends Address>(config: CctpProviderConfig<Usdc>) {
  return {
    async quote(request: CctpRequest): Promise<CctpQuote | undefined> {
      if (!isAddressEqual(request.token, config.steps.usdc)) {
        return undefined;
      }
      const destination = config.destinations.find(
        candidate =>
          candidate.chainId === request.destination.chainId &&
          isAddressEqual(candidate.usdc, request.destination.token),
      );
      if (!destination) {
        return undefined;
      }
      const finality = request.finality ?? CctpFinality.Fast;
      const finalityThreshold: number = finality;
      const fees = await fetchCctpFees({ domain: destination.domain }, config.api);
      const fee = fees.find(entry => entry.finalityThreshold === finalityThreshold);
      if (!fee) {
        throw new Error(`CCTP fees have no entry at finality ${finality}`);
      }
      const maxFee = cctpMaxFee(fee, request.amount);
      if (request.amount <= maxFee) {
        throw new Error(`The CCTP fee (${maxFee}) takes the whole burn (${request.amount})`);
      }
      const expectedOut = request.amount - maxFee;
      return {
        token: request.token,
        destination: request.destination,
        destinationDomain: destination.domain,
        finality,
        fee: maxFee,
        expectedOut,
      };
    },

    /** Circle always delivers, so `refundTo` is unused. */
    step(quote: CctpQuote, options: BridgeStepOptions): Step<Usdc, NO_TOKEN> {
      return config.steps.forward({
        destinationDomain: quote.destinationDomain,
        recipient: options.recipient,
        maxFee: quote.fee,
        minFinalityThreshold: quote.finality,
      });
    },
  } satisfies BridgeProvider<CctpRequest, CctpQuote>;
}
