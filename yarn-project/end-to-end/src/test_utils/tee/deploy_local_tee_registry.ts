import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { type TeeRegistryContract, deployNitroValidator, deployTeeRegistry } from '@oxide/l1-contracts';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';

import { deployTestCertManager } from './deploy_test_cert_manager.js';
import { LOCAL_DEV_PCR0, generateTestCertChain } from './gen_test_attestation.js';

/** Deploys a `TeeRegistry` for `LOCAL_DEV_PCR0` on a test cert chain, for tests that register no enclave. */
export async function deployLocalTeeRegistry(
  client: ExtendedViemWalletClient,
  args: { registry: EthAddress; rollupVersion: bigint },
): Promise<TeeRegistryContract> {
  const certManager = await deployTestCertManager(client, generateTestCertChain().rootArgs);
  const nitroValidator = await deployNitroValidator(client, certManager);
  return await deployTeeRegistry(client, {
    pcr0Hash: hashPcr0(LOCAL_DEV_PCR0),
    certManager,
    nitroValidator,
    registry: args.registry,
    rollupVersion: args.rollupVersion,
  });
}
