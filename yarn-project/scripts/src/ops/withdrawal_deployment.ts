import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';

import type { VersionState } from '@oxide/deploy-lib/state.js';
import { PlainWithdrawalExecutorAbi } from '@oxide/l1-contracts/artifacts.js';

import { parseAbi } from 'viem';

export interface WithdrawalDeployment {
  portal: EthAddress;
  token: EthAddress;
  l2Token: AztecAddress;
  executor: EthAddress;
}

export async function loadWithdrawalDeployment(
  state: Pick<VersionState, 'getPortal' | 'getL2Token' | 'getPlainWithdrawalExecutor' | 'token'>,
): Promise<WithdrawalDeployment> {
  const [portal, l2Token, executor, token] = await Promise.all([
    state.getPortal(),
    state.getL2Token(),
    state.getPlainWithdrawalExecutor(),
    state.token(),
  ]);
  if (!portal || !l2Token || !executor) {
    throw new Error('the selected deployment version has no complete withdrawal tuple.');
  }
  return {
    portal: EthAddress.fromString(portal),
    token: EthAddress.fromString(token),
    l2Token: AztecAddress.fromStringUnsafe(l2Token),
    executor: EthAddress.fromString(executor),
  };
}

export async function assertPlainWithdrawalExecutorBinding(
  l1Client: Pick<ExtendedViemWalletClient, 'readContract'>,
  deployment: WithdrawalDeployment,
): Promise<void> {
  const address = deployment.executor.toString() as `0x${string}`;
  const [portal, asset] = await Promise.all([
    l1Client.readContract({ address, abi: PlainWithdrawalExecutorAbi, functionName: 'PORTAL' }),
    l1Client.readContract({ address, abi: PlainWithdrawalExecutorAbi, functionName: 'ASSET' }),
  ]);
  if (
    String(portal).toLowerCase() !== deployment.portal.toString().toLowerCase() ||
    String(asset).toLowerCase() !== deployment.token.toString().toLowerCase()
  ) {
    throw new Error('the selected plain withdrawal executor does not match the selected Portal and token.');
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
