import { deployL1Contract } from '@aztec-labs/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { Address, PublicClient, WalletClient } from 'viem';

import { DepositSubsidyAbi, DepositSubsidyBytecode } from '../abis/DepositSubsidy.js';
import type { SIPAFactories } from './deploy_sipa_factory.js';

/** The sweep gas ceiling of the SIPAs of one factory. A listed factory with a zero ceiling sweeps without a subsidy. */
export interface SweepGasCeilingArg {
  sipaFactory: Address;
  gas: bigint;
}

export const DEPOSIT_SWEEP_GAS_CEILING = 278_000n;
export const REGISTRATION_SWEEP_GAS_CEILING = 855_000n;

/** The default ceiling of each factory of `sipaFactories`. Add-passkey is listed with 0: it sweeps without a subsidy. */
export function defaultSweepGasCeilings(sipaFactories: Partial<SIPAFactories>): SweepGasCeilingArg[] {
  const ceilings: [Address | undefined, bigint][] = [
    [sipaFactories.depositSIPAFactory, DEPOSIT_SWEEP_GAS_CEILING],
    [sipaFactories.registrationSIPAFactory, REGISTRATION_SWEEP_GAS_CEILING],
    [sipaFactories.addPasskeySIPAFactory, 0n],
  ];
  return ceilings.flatMap(([sipaFactory, gas]) => (sipaFactory ? [{ sipaFactory, gas }] : []));
}

/** `portal` is the version's Portal the deposit subsidy sweeps SIPAs into. `operationExecutor` is the executor that
 *  the relayer sends through: a sweep that a relayer sends from an EOA through it is paid its whole transaction gas,
 *  and any other caller gets no subsidy. The subsidy sweeps only the SIPAs of a listed factory; `initialCeilings`
 *  lists the first factories, and {@link setSweepGasCeiling} lists more. */
export async function deployDepositSubsidy(
  client: ExtendedViemWalletClient,
  owner: EthAddress,
  portal: EthAddress,
  operationExecutor: EthAddress,
  priceFeed: EthAddress,
  initialCeilings: readonly SweepGasCeilingArg[],
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, DepositSubsidyAbi, DepositSubsidyBytecode, [
    owner.toString(),
    portal.toString(),
    operationExecutor.toString(),
    priceFeed.toString(),
    initialCeilings,
  ]);
  return address;
}

/** List `sipaFactory` on `depositSubsidy` with a sweep gas ceiling of `gas`. `walletClient` must sign as its owner. */
export async function setSweepGasCeiling(
  walletClient: WalletClient,
  publicClient: PublicClient,
  depositSubsidy: Address,
  { sipaFactory, gas }: SweepGasCeilingArg,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: depositSubsidy,
    abi: DepositSubsidyAbi,
    functionName: 'setSweepGasCeiling',
    args: [sipaFactory, gas],
  } as never);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`DepositSubsidy.setSweepGasCeiling(${sipaFactory}, ${gas}) reverted in tx ${hash}`);
  }
}
