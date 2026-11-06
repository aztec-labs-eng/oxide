import type { Step, Vault, erc4626Steps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, type PublicClient, parseAbi } from 'viem';

import { apiCall, nowSeconds } from '../api.js';
import { assertSlippage, lessSlippage } from '../slippage.js';
import type { Quote, SwapProvider, SwapStepOptions } from '../types.js';

export type Erc4626ProviderConfig = {
  client: Pick<PublicClient, 'readContract'>;
  steps: ReturnType<typeof erc4626Steps>;
};

export type Erc4626Request<Asset extends Address = Address, Share extends Address = Address> = {
  vault: Vault<Asset, Share>;
  amount: bigint;
  /** The share price can rise before the steps run. */
  maxSlippageBps: number;
};

export type Erc4626Quote<Asset extends Address = Address, Share extends Address = Address> = Quote & {
  vault: Vault<Asset, Share>;
};

/** At the vault's `previewDeposit`. */
export function erc4626(c: Erc4626ProviderConfig) {
  const provider = {
    async quote<Asset extends Address, Share extends Address>(
      r: Erc4626Request<Asset, Share>,
    ): Promise<Erc4626Quote<Asset, Share>> {
      assertSlippage(r.maxSlippageBps);
      const expectedOut = await apiCall(
        'ERC-4626 vault read',
        c.client.readContract({
          address: r.vault.share,
          abi: VAULT_ABI,
          functionName: 'previewDeposit',
          args: [r.amount],
        }),
      );
      return {
        vault: r.vault,
        amount: r.amount,
        expectedOut,
        minOut: lessSlippage(expectedOut, r.maxSlippageBps),
        quotedAt: nowSeconds(),
      };
    },

    step<Asset extends Address, Share extends Address>(
      q: Erc4626Quote<Asset, Share>,
      o: SwapStepOptions = {},
    ): Step<Asset, Share> {
      return c.steps.deposit({ vault: q.vault, minOut: o.minOut ?? q.minOut });
    },
  } satisfies SwapProvider<Erc4626Request, Erc4626Quote>;
  return provider;
}

const VAULT_ABI = parseAbi(['function previewDeposit(uint256 assets) view returns (uint256)']);
