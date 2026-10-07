import { waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';

import { TeeRegistryContract } from '@oxide/l1-contracts';
import { fetchUnverifiedAttestation } from '@oxide/oxide-client/enclave_transport.js';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { getPcr0, hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';
import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';

import type { L1Lock } from './l1_lock.js';
import { expectL1Success } from './l1_tx.js';
import { setupContext } from './setup.js';
import type { VersionState } from './state.js';

/**
 * Register one fleet enclave: fetch its boot attestation, stage + verify it on L1, and `registerTee` on the
 * `TeeRegistry`. Registration is permissionless. The registry accepts only the PCR0 that it was deployed with.
 *
 * Caller: the per-version registrar Lambda (one call per launch lifecycle event), which hydrates
 * process.env for the version first.
 *
 * Idempotent/resumable at every stage: an enclave already registered skips that registration. Safe to re-invoke
 * after a timeout.
 *
 * Returns only after a checkpointed L2 block holds the `TeeRegistry` registration message. A proposed block whose
 * slot never checkpoints on L1 is pruned, so the default `proposed` wait is not enough.
 */

export interface RegisterInstanceOpts {
  version: string;
  state: VersionState;
  /** Held while sending L1 txs; registrars share the deployment env's key. */
  l1Lock: L1Lock;
}

export interface RegisteredInstance {
  ethAddress: string;
}

export async function registerTeeInstance(url: string, opts: RegisterInstanceOpts): Promise<RegisteredInstance> {
  const { version, state } = opts;
  const ctx = await setupContext({ l1: true, portal: true });
  const { node, portal, l1Client } = ctx;

  console.log(`Fetching boot attestation from ${url}...`);
  const { attestation, userData } = await fetchUnverifiedAttestation(url);
  const { publicKeyX, publicKeyY, encPubKeyX, encPubKeyY } = userData;
  const ethAddress = ethAddressFromSecpPublicKey({ x: publicKeyX, y: publicKeyY });
  console.log(`  enclave: eth=${ethAddress} secp256k1X=${publicKeyX.toString()}`);
  const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(attestation);

  // Only signers on the portal's own registry pass its L1 signature checks.
  const teeRegistryAddress = await portal.getTeeRegistry();
  const teeRegistry = new TeeRegistryContract(l1Client, teeRegistryAddress);

  // The fleet runs one EIF, so the live attestation's PCR0 must equal the locally-measured one the
  // deploy staged. A mismatch means the host is running different bytes.
  const expectedPcr0Hex = await state.getPcr0();
  if (!expectedPcr0Hex) {
    throw new Error(`register_instance: no pcr0 in SSM for '${version}'. Run the deploy's converge phase first.`);
  }
  const actualPcr0 = getPcr0(attestation);
  if (!Buffer.from(expectedPcr0Hex.replace(/^0x/, ''), 'hex').equals(actualPcr0)) {
    throw new Error(
      `register_instance: attestation PCR0 0x${actualPcr0.toString('hex')} does not match the deploy-time ` +
        `measurement ${expectedPcr0Hex} for '${version}'.`,
    );
  }
  // The registry accepts only its own PCR0. Check it before paying for the staging txs.
  const pcr0Hash = hashPcr0(actualPcr0);
  const registryPcr0Hash = await teeRegistry.getPcr0Hash();
  if (!pcr0Hash.equals(registryPcr0Hash)) {
    throw new Error(
      `register_instance: attestation PCR0 hash ${pcr0Hash} is not the PCR0 hash ${registryPcr0Hash} of ` +
        `TeeRegistry ${teeRegistry.address}.`,
    );
  }
  if (await teeRegistry.isTeeRegistered(ethAddress)) {
    console.log(`Enclave ${ethAddress} already on the TeeRegistry; resuming.`);
  } else {
    await opts.l1Lock.acquire(l1Client.account.address);
    try {
      // Staged verification: under EIP-7883 the COSE-Sign1 SHA-384 + ECDSA-P384 don't fit in one tx
      // alongside registerTee, so the cert chain and the two attestation halves are cached first.
      // All of it is permissionless.
      // Each staging step is skipped when a prior attempt already cached it on-chain — a read
      // instead of a redundant tx.
      const { ca: caStagingEntries, client: leafStagingEntry, leafCertHash } = getCertStagingEntries(attestation);
      console.log(`Staging Nitro certs (${caStagingEntries.length} CA intermediates + 1 leaf)...`);
      for (let i = 0; i < caStagingEntries.length; i++) {
        const { cert, parentCertHash, certHash } = caStagingEntries[i];
        if (await teeRegistry.isTeeCertStaged(certHash)) {
          console.log(`  intermediate[${i}] already staged; skipping`);
          continue;
        }
        const { txHash } = await expectL1Success(
          `verifyTeeCACert[${i}]`,
          teeRegistry.verifyTeeCACert(cert, parentCertHash, { waitForReceipt: true }),
        );
        console.log(`  intermediate[${i}] staged (tx=${txHash})`);
      }
      if (await teeRegistry.isTeeCertStaged(leafCertHash)) {
        console.log(`  leaf already staged (leafHash=${leafCertHash.toString()}); skipping`);
      } else {
        const { cert, parentCertHash } = leafStagingEntry;
        const { txHash } = await expectL1Success(
          'verifyTeeClientCert',
          teeRegistry.verifyTeeClientCert(cert, parentCertHash, { waitForReceipt: true }),
        );
        console.log(`  leaf staged (tx=${txHash}, leafHash=${leafCertHash.toString()})`);
      }

      console.log('Staging COSE-Sign1 verify (SHA-384, then ECDSA)...');
      if (await teeRegistry.isTeeAttestationHashStaged(attestationTbsKeccak)) {
        console.log('  attestation hash already staged; skipping');
      } else {
        await expectL1Success(
          'verifyTeeAttestationHash',
          teeRegistry.verifyTeeAttestationHash(attestationTbs, { waitForReceipt: true }),
        );
      }
      if (await teeRegistry.isTeeAttestationSigStaged(attestationTbsKeccak)) {
        console.log('  attestation sig already staged; skipping');
      } else {
        await expectL1Success(
          'verifyTeeAttestationSig',
          teeRegistry.verifyTeeAttestationSig(attestationTbsKeccak, signature, leafCertHash, { waitForReceipt: true }),
        );
      }

      console.log('Calling teeRegistry.registerTee on L1...');
      const { txHash } = await expectL1Success(
        'teeRegistry.registerTee',
        teeRegistry.registerTee(attestationTbs, signature, publicKeyX, publicKeyY, encPubKeyX, encPubKeyY, {
          waitForReceipt: true,
        }),
      );
      console.log(`  teeRegistry.registerTee tx: ${txHash}`);
    } finally {
      await opts.l1Lock.release();
    }
  }

  // Spends of this signer's notes prove this message, so the enclave must not sign before it is in the tree.
  const registration = await teeRegistry.getRegistrationMessage(ethAddress);
  console.log('Waiting for the TeeRegistry L1->L2 message...');
  await waitForL1ToL2MessageReady(node, registration.messageKey, {
    timeoutSeconds: 10 * 60,
    chainTip: 'checkpointed',
  });

  return { ethAddress: ethAddress.toString() };
}
