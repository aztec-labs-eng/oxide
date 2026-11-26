import { CctpFinality } from '@oxide/l1-contracts/cctp_bridge_on_withdraw.js';
import type { NO_TOKEN, Step, cctpSteps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, isAddressEqual } from 'viem';

import type { BridgeDestination, BridgeProvider, BridgeRequest, Quote } from '../types.js';
import { destinationBytes32, isSameDestination } from '../utils.js';
import { type CctpApiOptions, cctpMaxFee, fetchCctpFees } from './cctp_api.js';

/** `token` is USDC on the destination. */
export type CctpDestination = BridgeDestination & { domain: number };

export type CctpProviderConfig<Usdc extends Address> = {
  destinations: readonly CctpDestination[];
  steps: ReturnType<typeof cctpSteps<Usdc>>;
  api?: CctpApiOptions;
};

/** Circle always delivers, so a CCTP step needs no refund address. */
export type CctpStepOptions = {
  /** In the address format of the destination. On Solana, the USDC token account, which must exist. */
  recipient: string;
};

export type CctpRequest = BridgeRequest & {
  finality?: CctpFinality;
};

export type CctpQuote = Quote & {
  token: Address;
  destination: BridgeDestination;
  destinationDomain: number;
  finality: CctpFinality;
  fee: bigint;
};

/** The chains Circle forwards to. */
export const MAINNET_CCTP_DESTINATIONS: readonly CctpDestination[] = [
  { kind: 'evm', chainId: 42_161, domain: 3, token: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' },
  { kind: 'evm', chainId: 5_042, domain: 26, token: '0x3600000000000000000000000000000000000000' },
  { kind: 'evm', chainId: 43_114, domain: 1, token: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E' },
  { kind: 'evm', chainId: 8_453, domain: 6, token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  { kind: 'evm', chainId: 999, domain: 19, token: '0xb88339CB7199b77E23DB6E890353E22632Ba630f' },
  { kind: 'evm', chainId: 57_073, domain: 21, token: '0x2D270e6886d130D724215A266106e6832161EAEd' },
  { kind: 'evm', chainId: 59_144, domain: 11, token: '0x176211869cA2b568f2A7D4EE941E073a821EE1ff' },
  { kind: 'evm', chainId: 143, domain: 15, token: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603' },
  { kind: 'evm', chainId: 10, domain: 2, token: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85' },
  { kind: 'evm', chainId: 137, domain: 7, token: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359' },
  { kind: 'solana', domain: 5, token: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
  { kind: 'evm', chainId: 130, domain: 10, token: '0x078D782b760474a361dDA0AF3839290b0EF57AD6' },
  { kind: 'evm', chainId: 480, domain: 14, token: '0x79A02482A880bCE3F13e09Da970dC34db4CD24d1' },
];

export function cctp<Usdc extends Address>(config: CctpProviderConfig<Usdc>) {
  return {
    async quote(request: CctpRequest): Promise<CctpQuote | undefined> {
      if (!isAddressEqual(request.token, config.steps.usdc)) {
        return undefined;
      }
      const destination = config.destinations.find(candidate => isSameDestination(candidate, request.destination));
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

    step(quote: CctpQuote, options: CctpStepOptions): Step<Usdc, NO_TOKEN> {
      return config.steps.forward({
        destinationDomain: quote.destinationDomain,
        recipient: destinationBytes32(quote.destination, options.recipient),
        maxFee: quote.fee,
        minFinalityThreshold: quote.finality,
      });
    },
  } satisfies BridgeProvider<CctpRequest, CctpQuote, CctpStepOptions>;
}
