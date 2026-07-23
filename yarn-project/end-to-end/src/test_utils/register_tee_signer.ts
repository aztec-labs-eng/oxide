import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { Logger } from '@aztec/foundation/log';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import type { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';
import { computeAttestationUserData } from '@oxide/oxide-lib/attestation/user_data.js';
import { type TeeSigner, splitSecpCoord } from '@oxide/oxide-lib/types.js';

import { type TestCertChain, signCoseAttestation } from './gen_test_attestation.js';
import type { RollupSetup } from './rollup_setup.js';

/** The cert chain + PCR0 + attestation timestamp a portal was deployed against. Any number of peer
 *  signers can be registered against it: they share the deployed `TestCertManager` root and approved
 *  PCR0, so they differ only in the pubkeys their COSE attestation binds. */
export interface TeeAttestationChain {
  chain: TestCertChain;
  pcr0: Buffer;
  timestampMillis: number;
}

/**
 * Register a TEE signer on an already-deployed portal against `attestation`'s shared cert chain: sign
 * a COSE attestation binding the signer's keys, stage the Nitro verification (idempotent for the
 * chain-shared CA + leaf certs), `registerTee` on L1, then consume the mirrored registration on L2.
 * Called once per signer, so a portal can hold several interchangeable approved peers.
 */
export async function registerTeeSigner(params: {
  portal: OxidePortalContract;
  l2Token: OxideTokenContract;
  rollupSetup: RollupSetup;
  /** Aztec address that consumes the L2 registration message. */
  deployer: AztecAddress;
  attestation: TeeAttestationChain;
  signer: Pick<TeeSigner, 'publicKey' | 'encryptionPublicKey'>;
  logger?: Logger;
}): Promise<void> {
  const { portal, l2Token, rollupSetup, deployer, attestation, signer, logger } = params;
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
  // Split the COSE_Sign1 doc into (Sig_structure bytes, signature) and pre-compute the staging map
  // key in pure TS. Mirrors `NitroValidator.decodeAttestationTbs` byte-for-byte.
  const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(attestationCose);

  await portal.approveTeePcr0(hashPcr0(pcr0), { waitForReceipt: true });

  // Stage Nitro CA intermediates + leaf cert + COSE-Sign1 verify (SHA-384, then ECDSA) in the cert
  // manager / validator so `registerTee` only does CBOR parsing + storage writes. Under EIP-7883
  // (osaka) the COSE verify must be split across two staging txs to fit per-tx limits; mirrors
  // `scripts/src/deploy/register_enclave.ts`.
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

  logger?.info('Advancing L2 so the registration message is indexed and consumable');
  await rollupSetup.makeInboxMessageConsumable(teeAddedEvent.messageKey);

  logger?.info('Consuming registration message on L2');
  const { hi: xHi, lo: xLo } = splitSecpCoord(signer.publicKey.x);
  const { hi: yHi, lo: yLo } = splitSecpCoord(signer.publicKey.y);
  await l2Token.methods
    .consume_signer_registration(xHi, xLo, yHi, yLo, new Fr(teeAddedEvent.leafIndex))
    .send({ from: deployer });
}
