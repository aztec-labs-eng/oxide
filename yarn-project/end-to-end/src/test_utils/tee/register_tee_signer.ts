import type { Logger } from '@aztec-labs/foundation/log';

import type { TeeRegistryContract } from '@oxide/l1-contracts';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { computeAttestationUserData } from '@oxide/oxide-lib/attestation/user_data.js';
import type { EnclaveIdentity } from '@oxide/oxide-lib/types.js';

import type { RollupRoot } from '../rollup/rollup_setup.js';
import { type TestCertChain, signCoseAttestation } from './gen_test_attestation.js';

/** EIP-7825: the most gas that an L1 transaction can declare. */
const MAX_L1_TX_GAS = 2n ** 24n;

/** The cert chain + PCR0 + attestation timestamp a `TeeRegistry` was deployed against. */
export interface TeeAttestationChain {
  chain: TestCertChain;
  pcr0: Buffer;
  timestampMillis: number;
}

/**
 * Register a TEE signer on an already-deployed `TeeRegistry` against `attestation`'s shared cert chain.
 * Returns the `TeeRegistry` registration leaf index.
 */
export async function registerTeeSigner(params: {
  teeRegistry: TeeRegistryContract;
  rollupSetup: RollupRoot;
  attestation: TeeAttestationChain;
  signer: EnclaveIdentity;
  logger?: Logger;
}): Promise<bigint> {
  const { teeRegistry, rollupSetup, attestation, signer, logger } = params;
  const { chain, pcr0, timestampMillis } = attestation;

  const userData = computeAttestationUserData({
    publicKeyX: signer.publicKey.x,
    publicKeyY: signer.publicKey.y,
    encPubKeyX: signer.encryptionPublicKey.x,
    encPubKeyY: signer.encryptionPublicKey.y,
  });
  const attestationCose = signCoseAttestation(chain, {
    pcr0,
    userData,
    timestampMillis,
    moduleId: 'see attestation.cose',
  });

  logger?.info('Registering the TEE on the TeeRegistry against the real Nitro pipeline');
  const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(attestationCose);

  // Each staging step declares the EIP-7825 per-tx gas cap instead of an estimate. The client cert check uses about 13M
  // gas, and the estimate of a check can exceed the cap, which a chain that enforces EIP-7825 refuses.
  const staged = { waitForReceipt: true, gas: MAX_L1_TX_GAS };
  const { ca, client, leafCertHash } = getCertStagingEntries(attestationCose);
  for (const { cert, parentCertHash } of ca) {
    await teeRegistry.verifyTeeCACert(cert, parentCertHash, staged);
  }
  await teeRegistry.verifyTeeClientCert(client.cert, client.parentCertHash, staged);
  await teeRegistry.verifyTeeAttestationHash(attestationTbs, staged);
  await teeRegistry.verifyTeeAttestationSig(attestationTbsKeccak, signature, leafCertHash, staged);

  await teeRegistry.registerTee(
    attestationTbs,
    signature,
    signer.publicKey.x,
    signer.publicKey.y,
    signer.encryptionPublicKey.x,
    signer.encryptionPublicKey.y,
    { waitForReceipt: true },
  );

  const registration = await teeRegistry.getRegistrationMessage(signer.ethAddress);

  logger?.info('Advancing L2 so the registration message is in the tree');
  await rollupSetup.makeInboxMessageConsumable(registration.messageKey);
  return registration.leafIndex;
}
