import { type Address, type Hex, type PublicClient, encodeFunctionData, erc20Abi } from 'viem';

import type { DomainAuthArg, K1PointArg } from './account_registry.js';
import { RegistrationControllerAbi } from './artifacts.js';

/** The user record a registration writes, plus the L2 note commitment the accompanying deposit credits. */
export type RegistrationRecordArg = {
  nameHash: Hex;
  l2Address: Hex;
  rollupVersion: bigint;
  publicKey: K1PointArg;
  resolver: Address;
  recipientCommitment: Hex;
};

/** The controller's immutable fee schedule plus the current fee recipient. */
export type RegistrationTerms = {
  /** Minimum amount bridged to L2, on top of the registration fee. */
  registrationMin: bigint;
  /** Fee paid to `feeRecipient`. */
  registrationFee: bigint;
  feeRecipient: Address;
};

export async function readRegistrationTerms(
  publicClient: PublicClient,
  registrationController: Address,
): Promise<RegistrationTerms> {
  const contract = { address: registrationController, abi: RegistrationControllerAbi } as const;
  const [registrationMin, registrationFee, feeRecipient] = await Promise.all([
    publicClient.readContract({ ...contract, functionName: 'REGISTRATION_MIN' } as any),
    publicClient.readContract({ ...contract, functionName: 'REGISTRATION_FEE' } as any),
    publicClient.readContract({ ...contract, functionName: 'feeRecipient' } as any),
  ]);
  return {
    registrationMin: registrationMin as bigint,
    registrationFee: registrationFee as bigint,
    feeRecipient: feeRecipient as Address,
  };
}

/// Calldata for `registerAndDeposit(amount, record, domainAuth)`. The caller is the owner 4337 account, so this
/// rides inside an account `execute` batch, after an `approve` of the controller for `amount` of the fee token
/// (see {@link encodeErc20Approve}).
export function encodeRegisterAndDeposit(
  amount: bigint,
  record: RegistrationRecordArg,
  domainAuth: DomainAuthArg,
): Hex {
  return encodeFunctionData({
    abi: RegistrationControllerAbi,
    functionName: 'registerAndDeposit',
    args: [amount, record, domainAuth],
  });
}

/// Stock ERC-20 `approve(spender, amount)` calldata — the batch leg that lets the controller pull the fee token.
export function encodeErc20Approve(spender: Address, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] });
}
