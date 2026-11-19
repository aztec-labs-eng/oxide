import { type Address, type Hex, type PublicClient, size, zeroHash } from 'viem';

import { type R1PublicKeyArg, encodeAddAuthKey } from './account.js';
import { RegistrationSIPAAbi } from './artifacts.js';
import { type PackedUserOperation, packU128LimbsToBytes32 } from './entrypoint.js';

// Mirror `RegistrationSIPA.R1_INSTALL_*`.
export const R1_INSTALL_VERIFICATION_GAS = 155_000n;
export const R1_INSTALL_CALL_GAS_BASE = 390_000n;
export const R1_INSTALL_CALL_GAS_PER_WORD = 145_000n;

/** The gas limits a RegistrationSIPA puts in the R1 install UserOp. */
export interface R1InstallGas {
  verification: bigint;
  callBase: bigint;
  callPerWord: bigint;
}

/** The limits of a registration SIPA built from this source. A SIPA of an earlier factory can use other limits; read
 *  them with `readR1InstallGas`. */
export const R1_INSTALL_GAS: R1InstallGas = {
  verification: R1_INSTALL_VERIFICATION_GAS,
  callBase: R1_INSTALL_CALL_GAS_BASE,
  callPerWord: R1_INSTALL_CALL_GAS_PER_WORD,
};

/** The gas limits that a registration SIPA implementation, or a clone of it, puts in the R1 install UserOp. */
export async function readR1InstallGas(publicClient: PublicClient, registrationSIPA: Address): Promise<R1InstallGas> {
  const read = async (
    functionName: 'R1_INSTALL_VERIFICATION_GAS' | 'R1_INSTALL_CALL_GAS_BASE' | 'R1_INSTALL_CALL_GAS_PER_WORD',
  ) =>
    (await publicClient.readContract({ address: registrationSIPA, abi: RegistrationSIPAAbi, functionName })) as bigint;
  const [verification, callBase, callPerWord] = await Promise.all([
    read('R1_INSTALL_VERIFICATION_GAS'),
    read('R1_INSTALL_CALL_GAS_BASE'),
    read('R1_INSTALL_CALL_GAS_PER_WORD'),
  ]);
  return { verification, callBase, callPerWord };
}

// Metadata of 32 bytes or more also writes a length word.
export function r1InstallCallGas(metadata: Hex, gas: R1InstallGas = R1_INSTALL_GAS): bigint {
  const length = size(metadata);
  const words = Math.ceil(length / 32) + (length >= 32 ? 1 : 0);
  return gas.callBase + gas.callPerWord * BigInt(words);
}

/// The unsigned UserOp the RegistrationSIPA bundles to install `key` on `owner`. The bootstrap key signs
/// the EntryPoint's hash of it; any other field value fails the sweep with `AA24 signature error`. `gas` must be
/// the limits of the SIPA that does the sweep.
export function buildR1InstallUserOp(
  owner: Address,
  nonce: bigint,
  key: R1PublicKeyArg,
  metadata: Hex,
  gas: R1InstallGas = R1_INSTALL_GAS,
): PackedUserOperation {
  return {
    sender: owner,
    nonce,
    initCode: '0x',
    callData: encodeAddAuthKey(key, metadata),
    accountGasLimits: packU128LimbsToBytes32(gas.verification, r1InstallCallGas(metadata, gas)),
    preVerificationGas: 0n,
    gasFees: zeroHash,
    paymasterAndData: '0x',
    signature: '0x',
  };
}
