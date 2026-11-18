import type { Step, Vault, erc4626Steps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, type PublicClient, parseAbi } from 'viem';

import type { Quote, SwapProvider, SwapStepOptions } from '../types.js';
import { stepMinOut } from '../utils.js';

export type Erc4626ProviderConfig = {
  client: Pick<PublicClient, 'readContract'>;
  steps: ReturnType<typeof erc4626Steps>;
};

export type Erc4626Request<Asset extends Address = Address, Share extends Address = Address> = {
  vault: Vault<Asset, Share>;
  amount: bigint;
};

export type Erc4626Quote<Asset extends Address = Address, Share extends Address = Address> = Quote & {
  vault: Vault<Asset, Share>;
};

export function erc4626(config: Erc4626ProviderConfig) {
  return {
    async quote<Asset extends Address, Share extends Address>(
      request: Erc4626Request<Asset, Share>,
    ): Promise<Erc4626Quote<Asset, Share>> {
      const expectedOut = await config.client.readContract({
        address: request.vault.share,
        abi: VAULT_ABI,
        functionName: 'previewDeposit',
        args: [request.amount],
      });
      return {
        vault: request.vault,
        expectedOut,
      };
    },

    step<Asset extends Address, Share extends Address>(
      quote: Erc4626Quote<Asset, Share>,
      options: SwapStepOptions,
    ): Step<Asset, Share> {
      return config.steps.deposit({ vault: quote.vault, minOut: stepMinOut(quote, options) });
    },
  } satisfies SwapProvider<Erc4626Request, Erc4626Quote>;
}

const VAULT_ABI = parseAbi(['function previewDeposit(uint256 assets) view returns (uint256)']);
