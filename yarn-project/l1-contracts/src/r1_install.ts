import { type Address, type Hex, type PublicClient, size, zeroHash } from 'viem';

import { type AuthKeyEntry, encodeAddAuthKey, encodeExecuteBatch } from './account.js';
import { RegistrationSIPAAbi } from './artifacts.js';
import { type PackedUserOperation, packU128LimbsToBytes32 } from './entrypoint.js';

// Mirror `RegistrationSIPA.R1_INSTALL_*`.
export const R1_INSTALL_VERIFICATION_GAS = 155_000n;
export const R1_INSTALL_CALL_GAS_BASE = 390_000n;
export const R1_INSTALL_CALL_GAS_PER_WORD = 145_000n;
export const R1_INSTALL_BATCH_CALL_GAS = 20_000n;

/** The gas limits a RegistrationSIPA puts in the R1 install UserOp. */
export interface R1InstallGas {
  verification: bigint;
  callBase: bigint;
  callPerWord: bigint;
  /** The call gas of the ERC-7821 batch that holds the `addAuthKey` calls. */
  batchCall: bigint;
}

/** The limits of a registration SIPA built from this source. A SIPA of an earlier factory can use other limits; read
 *  them with `readR1InstallGas`. */
export const R1_INSTALL_GAS: R1InstallGas = {
  verification: R1_INSTALL_VERIFICATION_GAS,
  callBase: R1_INSTALL_CALL_GAS_BASE,
  callPerWord: R1_INSTALL_CALL_GAS_PER_WORD,
  batchCall: R1_INSTALL_BATCH_CALL_GAS,
};

/** The gas limits that a registration SIPA implementation, or a clone of it, puts in the R1 install UserOp. */
export async function readR1InstallGas(publicClient: PublicClient, registrationSIPA: Address): Promise<R1InstallGas> {
  const read = async (
    functionName:
      | 'R1_INSTALL_VERIFICATION_GAS'
      | 'R1_INSTALL_CALL_GAS_BASE'
      | 'R1_INSTALL_CALL_GAS_PER_WORD'
      | 'R1_INSTALL_BATCH_CALL_GAS',
  ) =>
    (await publicClient.readContract({ address: registrationSIPA, abi: RegistrationSIPAAbi, functionName })) as bigint;
  const [verification, callBase, callPerWord, batchCall] = await Promise.all([
    read('R1_INSTALL_VERIFICATION_GAS'),
    read('R1_INSTALL_CALL_GAS_BASE'),
    read('R1_INSTALL_CALL_GAS_PER_WORD'),
    read('R1_INSTALL_BATCH_CALL_GAS'),
  ]);
  return { verification, callBase, callPerWord, batchCall };
}

// Metadata of 32 bytes or more also writes a length word.
export function r1InstallCallGas(metadata: Hex, gas: R1InstallGas = R1_INSTALL_GAS): bigint {
  const length = size(metadata);
  const words = Math.ceil(length / 32) + (length >= 32 ? 1 : 0);
  return gas.callBase + gas.callPerWord * BigInt(words);
}

/// The unsigned UserOp the RegistrationSIPA bundles to install `keys` on `owner`. The bootstrap key signs
/// the EntryPoint's hash of it; any other field value fails the sweep with `AA24 signature error`. `gas` must be
/// the limits of the SIPA that does the sweep. The op is one ERC-7821 batch of an `addAuthKey` call for each key.
export function buildR1InstallUserOp(
  owner: Address,
  nonce: bigint,
  keys: readonly AuthKeyEntry[],
  gas: R1InstallGas = R1_INSTALL_GAS,
): PackedUserOperation {
  const calls = keys.map(({ key, metadata }) => ({ target: owner, value: 0n, data: encodeAddAuthKey(key, metadata) }));
  const callGas = keys.reduce((total, { metadata }) => total + r1InstallCallGas(metadata, gas), gas.batchCall);
  return {
    sender: owner,
    nonce,
    initCode: '0x',
    callData: encodeExecuteBatch(calls),
    accountGasLimits: packU128LimbsToBytes32(gas.verification, callGas),
    preVerificationGas: 0n,
    gasFees: zeroHash,
    paymasterAndData: '0x',
    signature: '0x',
  };
}
