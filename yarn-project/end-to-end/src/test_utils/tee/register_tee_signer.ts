import type { Logger } from '@aztec/foundation/log';

import type { OxidePortalContract, TeeRegistryContract } from '@oxide/l1-contracts';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';
import { computeAttestationUserData } from '@oxide/oxide-lib/attestation/user_data.js';
import type { TeeSigner } from '@oxide/oxide-lib/types.js';

import type { RollupSetup } from '../rollup/rollup_setup.js';
import { type TestCertChain, signCoseAttestation } from './gen_test_attestation.js';

/** The cert chain + PCR0 + attestation timestamp a portal was deployed against. */
export interface TeeAttestationChain {
  chain: TestCertChain;
  pcr0: Buffer;
  timestampMillis: number;
}

/**
 * Register a TEE signer on an already-deployed portal and `TeeRegistry` against `attestation`'s shared cert chain.
 * Returns the `TeeRegistry` registration leaf index.
 */
export async function registerTeeSigner(params: {
  portal: OxidePortalContract;
  teeRegistry: TeeRegistryContract;
  rollupSetup: RollupSetup;
  attestation: TeeAttestationChain;
  signer: Pick<TeeSigner, 'publicKey' | 'encryptionPublicKey' | 'ethAddress'>;
  logger?: Logger;
}): Promise<bigint> {
  const { portal, teeRegistry, rollupSetup, attestation, signer, logger } = params;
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

  logger?.info('Registering TEE on L1 portal against the real Nitro pipeline');
  const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(attestationCose);

  await portal.approveTeePcr0(hashPcr0(pcr0), { waitForReceipt: true });

  const { ca, client, leafCertHash } = getCertStagingEntries(attestationCose);
  for (const { cert, parentCertHash } of ca) {
    await portal.verifyTeeCACert(cert, parentCertHash, { waitForReceipt: true });
  }
  await portal.verifyTeeClientCert(client.cert, client.parentCertHash, { waitForReceipt: true });
  await portal.verifyTeeAttestationHash(attestationTbs, { waitForReceipt: true });
  await portal.verifyTeeAttestationSig(attestationTbsKeccak, signature, leafCertHash, { waitForReceipt: true });

  await portal.registerTee(
    attestationTbs,
    signature,
    signer.publicKey.x,
    signer.publicKey.y,
    signer.encryptionPublicKey.x,
    signer.encryptionPublicKey.y,
    { waitForReceipt: true },
  );

  logger?.info('Registering the TEE on the TeeRegistry');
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
