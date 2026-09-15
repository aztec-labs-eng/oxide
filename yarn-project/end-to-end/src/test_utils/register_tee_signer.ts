import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { Logger } from '@aztec/foundation/log';

import type { OxidePortalContract, TeeRegistryContract } from '@oxide/l1-contracts';
import type { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';
import { computeAttestationUserData } from '@oxide/oxide-lib/attestation/user_data.js';
import { type TeeSigner, splitSecpCoord } from '@oxide/oxide-lib/types.js';

import { type TestCertChain, signCoseAttestation } from './gen_test_attestation.js';
import type { RollupSetup } from './rollup_setup.js';

/** The cert chain + PCR0 + attestation timestamp a portal and its TeeRegistry were deployed against. */
export interface TeeAttestationChain {
  chain: TestCertChain;
  pcr0: Buffer;
  timestampMillis: number;
}

/**
 * Register a TEE signer on an already-deployed portal and its TeeRegistry against `attestation`'s
 * shared cert chain.
 */
export async function registerTeeSigner(params: {
  portal: OxidePortalContract;
  teeRegistry: TeeRegistryContract;
  l2Token: OxideTokenContract;
  rollupSetup: RollupSetup;
  /** Aztec address that consumes the L2 registration message. */
  deployer: AztecAddress;
  attestation: TeeAttestationChain;
  signer: Pick<TeeSigner, 'publicKey' | 'encryptionPublicKey'>;
  logger?: Logger;
}): Promise<void> {
  const { portal, teeRegistry, l2Token, rollupSetup, deployer, attestation, signer, logger } = params;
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

  const { event: teeAddedEvent } = await portal.registerTee(
    attestationTbs,
    signature,
    signer.publicKey.x,
    signer.publicKey.y,
    signer.encryptionPublicKey.x,
    signer.encryptionPublicKey.y,
    { waitForReceipt: true },
  );
  if (!teeAddedEvent) {
    throw new Error('Could not locate TEEAdded event in L1 receipt');
  }

  // The registry shares the portal's cert manager and nitro validator, so the staging above covers both.
  logger?.info('Registering the same TEE on the L1 TeeRegistry');
  const { event: registryEvent } = await teeRegistry.registerTee(
    attestationTbs,
    signature,
    signer.publicKey.x,
    signer.publicKey.y,
    signer.encryptionPublicKey.x,
    signer.encryptionPublicKey.y,
    { waitForReceipt: true },
  );
  if (!registryEvent) {
    throw new Error('Could not locate TEEAdded event in the TeeRegistry receipt');
  }
  if (!registryEvent.tee.equals(teeAddedEvent.tee)) {
    throw new Error(`TeeRegistry bound ${registryEvent.tee}, portal bound ${teeAddedEvent.tee}`);
  }

  logger?.info('Advancing L2 so the registration message is indexed and consumable');
  await rollupSetup.makeInboxMessageConsumable(teeAddedEvent.messageKey);

  logger?.info('Consuming registration message on L2');
  const { hi: xHi, lo: xLo } = splitSecpCoord(signer.publicKey.x);
  const { hi: yHi, lo: yLo } = splitSecpCoord(signer.publicKey.y);
  await l2Token.methods
    .consume_signer_registration(xHi, xLo, yHi, yLo, new Fr(teeAddedEvent.leafIndex))
    .send({ from: deployer });
}
