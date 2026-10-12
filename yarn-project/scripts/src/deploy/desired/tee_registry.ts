import { Fr } from '@aztec-labs/foundation/curves/bn254';

import { TeeRegistryAbi, TeeRegistryBytecode } from '@oxide/l1-contracts/artifacts.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';
import { TEE_REGISTRY_L2_RECIPIENT } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { type Address, type Hex, encodeDeployData, keccak256, stringToHex } from 'viem';

import { create2Address } from './l1_tuple.js';
import type { DesiredEnvironment } from './spec.js';

export interface PredictedTeeRegistry {
  address: Address;
  salt: Hex;
  initcode: Hex;
  /** Keyed by getter name. */
  immutables: Record<string, string>;
}

/** Labels with the same enclave measurement and rollup version share one `TeeRegistry`. */
export function predictTeeRegistry(
  spec: DesiredEnvironment,
  rollupVersion: string,
  pcr0: string,
): PredictedTeeRegistry {
  const immutables = {
    PCR0_HASH: hashPcr0(Buffer.from(pcr0, 'hex')).toString(),
    TEE_CERT_MANAGER: spec.l1.certManager.address,
    TEE_NITRO_VALIDATOR: spec.l1.nitroValidator.address,
    ROLLUP_VERSION: rollupVersion,
    L2_RECIPIENT: new Fr(TEE_REGISTRY_L2_RECIPIENT).toString(),
  };
  const initcode = encodeDeployData({
    abi: TeeRegistryAbi,
    bytecode: TeeRegistryBytecode,
    args: [
      immutables.PCR0_HASH as Hex,
      immutables.TEE_CERT_MANAGER as Address,
      immutables.TEE_NITRO_VALIDATOR as Address,
      spec.l1.aztecRegistry.address as Address,
      BigInt(rollupVersion),
      immutables.L2_RECIPIENT as Hex,
    ],
  });
  const salt = keccak256(stringToHex(`${spec.environment}/teeRegistry`));
  return { address: create2Address(salt, initcode), salt, initcode, immutables };
}
