import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';

import * as env from '@oxide/deploy-lib/env.js';
import { StablecoinWithdrawalExecutorAbi } from '@oxide/l1-contracts/artifacts.js';

import { parseAbi } from 'viem';

/** The L1 and L2 contracts a stablecoin withdrawal spans. */
export interface WithdrawalDeployment {
  portal: EthAddress;
  token: EthAddress;
  l2Token: AztecAddress;
  executor: EthAddress;
}

/**
 * The tuple `scripts/.env` names: `PORTAL_ADDRESS`, `TOKEN_ADDRESS`, `L2_TOKEN_ADDRESS` and
 * `PLAIN_WITHDRAWAL_EXECUTOR_ADDRESS`, copied from the environment's published manifest entry. A missing variable
 * fails here, by name, before any L1 or L2 client is built.
 */
export function loadWithdrawalDeployment(): WithdrawalDeployment {
  return {
    portal: EthAddress.fromString(env.portalAddress()),
    token: EthAddress.fromString(env.tokenAddress()),
    l2Token: env.l2TokenAddress(),
    executor: EthAddress.fromString(env.plainWithdrawalExecutorAddress()),
  };
}

export async function assertStablecoinWithdrawalExecutorBinding(
  l1Client: Pick<ExtendedViemWalletClient, 'readContract'>,
  deployment: WithdrawalDeployment,
): Promise<void> {
  const address = deployment.executor.toString() as `0x${string}`;
  const [portal, asset] = await Promise.all([
    l1Client.readContract({ address, abi: StablecoinWithdrawalExecutorAbi, functionName: 'PORTAL' }),
    l1Client.readContract({ address, abi: StablecoinWithdrawalExecutorAbi, functionName: 'ASSET' }),
  ]);
  if (
    String(portal).toLowerCase() !== deployment.portal.toString().toLowerCase() ||
    String(asset).toLowerCase() !== deployment.token.toString().toLowerCase()
  ) {
    throw new Error('the selected stablecoin withdrawal executor does not match the selected Portal and token.');
  }
}

const LEGACY_FPC_FUNDING_CUT_ABI = parseAbi(['function FPC_FUNDING_CUT() view returns (uint256)']);

/**
 * Rejects a Portal that takes the FPC funding cut. The withdrawal amount math does not model the cut, so a relayer
 * tip that it accepts can exceed what such a Portal pays the executor, and the L1 withdrawal then reverts.
 */
export async function assertPortalTakesNoFundingCut(
  l1Client: Pick<ExtendedViemWalletClient, 'readContract'>,
  deployment: WithdrawalDeployment,
): Promise<void> {
  const cut = await l1Client
    .readContract({
      address: deployment.portal.toString() as `0x${string}`,
      abi: LEGACY_FPC_FUNDING_CUT_ABI,
      functionName: 'FPC_FUNDING_CUT',
    })
    // A Portal without the getter takes no cut.
    .catch(() => 0n);
  if (cut > 0n) {
    throw new Error(
      `the selected Portal takes an FPC funding cut of ${cut}; withdraw from it with a checkout that models the cut.`,
    );
  }
}
