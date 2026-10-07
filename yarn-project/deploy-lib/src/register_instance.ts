import { waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';

import { TeeRegistryContract } from '@oxide/l1-contracts';
import { fetchUnverifiedAttestation } from '@oxide/oxide-client/enclave_transport.js';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { getPcr0, getPcr0Hash } from '@oxide/oxide-lib/attestation/pcr0.js';
import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';

import type { L1Lock } from './l1_lock.js';
import { expectL1Success } from './l1_tx.js';
import { setupContext } from './setup.js';
import type { VersionState } from './state.js';

/**
 * Register one fleet enclave: fetch its boot attestation, stage + verify it on L1, and `registerTee` on the
 * portal and on the `TeeRegistry`. This is the permissionless per-instance half of registration — the owner-only half (PCR0 approval, renounce)
 * runs once in the deploy's approve-pcr0 phase before any instance comes up.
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
  const teeRegistryAddress = await state.getTeeRegistry();
  if (!teeRegistryAddress) {
    throw new Error(
      `register_instance: no tee-registry in SSM for '${version}'. Run the deploy's converge phase first.`,
    );
  }
  const ctx = await setupContext({ l1: true, portal: true });
  const { node, portal, l1Client } = ctx;

  console.log(`Fetching boot attestation from ${url}...`);
  const { attestation, userData } = await fetchUnverifiedAttestation(url);
  const { publicKeyX, publicKeyY, encPubKeyX, encPubKeyY } = userData;
  const ethAddress = ethAddressFromSecpPublicKey({ x: publicKeyX, y: publicKeyY });
  console.log(`  enclave: eth=${ethAddress} secp256k1X=${publicKeyX.toString()}`);
  const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(attestation);

  const teeRegistry = new TeeRegistryContract(l1Client, teeRegistryAddress as `0x${string}`);

  // The fleet runs one EIF, so the live attestation's PCR0 must equal the locally-measured one the
  // deploy staged (and its approve-pcr0 phase approved). A mismatch means the host is running different bytes.
  const pcr0Hash = getPcr0Hash(attestation);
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
  if (!(await portal.isPcr0Approved(pcr0Hash))) {
    throw new Error(
      "register_instance: PCR0 not in the portal allow-list. Run the deploy's approve-pcr0 phase first — it " +
        'approves the locally-measured PCR0 (owner op) before raising fleet capacity.',
    );
  }

  const existingBinding = await portal.getTeeBinding(ethAddress);

  if (!existingBinding.pcr0Hash.isZero()) {
    console.log(`Enclave ${ethAddress} already bound on L1; resuming.`);
    if (!publicKeyX.equals(existingBinding.keys.pubKeyX) || !publicKeyY.equals(existingBinding.keys.pubKeyY)) {
      throw new Error(
        `On-chain binding for ${ethAddress} has different signing keys than the live enclave attestation — ` +
          'the address collided with a stale binding, which should be impossible.',
      );
    }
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
        if (await portal.isTeeCertStaged(certHash)) {
          console.log(`  intermediate[${i}] already staged; skipping`);
          continue;
        }
        const { txHash } = await expectL1Success(
          `verifyTeeCACert[${i}]`,
          portal.verifyTeeCACert(cert, parentCertHash, { waitForReceipt: true }),
        );
        console.log(`  intermediate[${i}] staged (tx=${txHash})`);
      }
      if (await portal.isTeeCertStaged(leafCertHash)) {
        console.log(`  leaf already staged (leafHash=${leafCertHash.toString()}); skipping`);
      } else {
        const { cert, parentCertHash } = leafStagingEntry;
        const { txHash } = await expectL1Success(
          'verifyTeeClientCert',
          portal.verifyTeeClientCert(cert, parentCertHash, { waitForReceipt: true }),
        );
        console.log(`  leaf staged (tx=${txHash}, leafHash=${leafCertHash.toString()})`);
      }

      console.log('Staging COSE-Sign1 verify (SHA-384, then ECDSA)...');
      if (await portal.isTeeAttestationHashStaged(attestationTbsKeccak)) {
        console.log('  attestation hash already staged; skipping');
      } else {
        await expectL1Success(
          'verifyTeeAttestationHash',
          portal.verifyTeeAttestationHash(attestationTbs, { waitForReceipt: true }),
        );
      }
      if (await portal.isTeeAttestationSigStaged(attestationTbsKeccak)) {
        console.log('  attestation sig already staged; skipping');
      } else {
        await expectL1Success(
          'verifyTeeAttestationSig',
          portal.verifyTeeAttestationSig(attestationTbsKeccak, signature, leafCertHash, { waitForReceipt: true }),
        );
      }

      console.log('Calling portal.registerTee on L1...');
      const { txHash, receipt } = await expectL1Success(
        'registerTee',
        portal.registerTee(attestationTbs, signature, publicKeyX, publicKeyY, encPubKeyX, encPubKeyY, {
          waitForReceipt: true,
        }),
      );
      console.log(`  registerTee tx: ${txHash} (block ${receipt!.blockNumber})`);
      if (receipt!.status !== 'success') {
        // Mined but reverted: re-simulate at the landing block so viem decodes the custom error name.
        const writeContract = portal.getWriteContract();
        try {
          await writeContract.simulate.registerTee(
            [
              `0x${attestationTbs.toString('hex')}`,
              `0x${signature.toString('hex')}`,
              publicKeyX.toString() as `0x${string}`,
              publicKeyY.toString() as `0x${string}`,
              encPubKeyX.toString() as `0x${string}`,
              encPubKeyY.toString() as `0x${string}`,
            ],
            { blockNumber: receipt!.blockNumber },
          );
        } catch (e) {
          throw new Error(`registerTee reverted on-chain: ${(e as Error).message}\n  tx: ${txHash}`);
        }
        throw new Error(
          `registerTee reverted but re-simulation succeeded — possible race / state drift. tx: ${txHash}`,
        );
      }
    } finally {
      await opts.l1Lock.release();
    }
  }

  if (await teeRegistry.isTeeRegistered(ethAddress)) {
    console.log(`Enclave ${ethAddress} already on the TeeRegistry; skipping.`);
  } else {
    await opts.l1Lock.acquire(l1Client.account.address);
    try {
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
