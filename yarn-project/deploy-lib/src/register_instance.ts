import { Fr } from '@aztec/aztec.js/fields';
import type { AccountManager } from '@aztec/aztec.js/wallet';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { deriveStorageSlotInMap } from '@aztec/stdlib/hash';

import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { fetchUnverifiedAttestation } from '@oxide/oxide-client/enclave_transport.js';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { getPcr0, getPcr0Hash } from '@oxide/oxide-lib/attestation/pcr0.js';
import { computeAttestationUserData, ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readDevL2AccountAddress, readDevL2AccountSecret } from './aws_env.js';
import { profileFor } from './env_profile.js';
import type { L1Lock } from './l1_lock.js';
import { expectL1Success } from './l1_tx.js';
import { type ScriptContext, ensureAccountDeployed, getOrCreateAccount, setupContext } from './setup.js';
import type { DeployEnv, VersionState } from './state.js';
import { driveUntilL1ToL2Ready } from './wait_l1_to_l2.js';

/**
 * Register one fleet enclave: fetch its boot attestation, stage + verify it on L1, `registerTee`,
 * then consume the resulting L1→L2 message into the L2 token's `approved_signers` map. This is the
 * permissionless per-instance half of registration — the owner-only half (PCR0 approval, renounce)
 * runs once in 04-register before any instance comes up.
 *
 * Callers: the per-version registrar Lambda (one call per launch lifecycle event) and 04-register's
 * `--env local` single-enclave path. Both hydrate process.env for the version first.
 *
 * Idempotent/resumable at every stage: an enclave already bound on L1 skips to the L2 consume; a
 * signer already approved on L2 skips that too. Safe to re-invoke after a timeout.
 */

const ATTESTATIONS_DIR = process.env.TEE_ATTESTATION_DIR ?? '.attestations';

interface SignerCoords {
  xHi: Fr;
  xLo: Fr;
  yHi: Fr;
  yLo: Fr;
}

export interface RegisterInstanceOpts {
  env: DeployEnv;
  version: string;
  state: VersionState;
  /** Search floor for the resume path's TEEAdded log scan. */
  registrationBlock?: bigint;
  /** Reuse an existing context (the CLI passes its own); the Lambda lets one be created. */
  ctx?: ScriptContext;
  /** Held while sending L1 txs; registrars sharing the env's key must pass one (the CLI's local path has no peers). */
  l1Lock?: L1Lock;
}

export interface RegisteredInstance {
  ethAddress: string;
}

export async function registerTeeInstance(url: string, opts: RegisterInstanceOpts): Promise<RegisteredInstance> {
  const { env, version, state } = opts;
  const profile = profileFor(env);
  const ctx =
    opts.ctx ??
    (await setupContext({
      l1: true,
      portal: true,
      l2Token: true,
      feePayment: profile.feePayment,
    }));
  const { node, portal, wallet, paymentMethod, l2Token, l1Client } = ctx;

  console.log(`Fetching boot attestation from ${url}...`);
  const { attestation, userData } = await fetchUnverifiedAttestation(url);
  const { publicKeyX, publicKeyY, encPubKeyX, encPubKeyY } = userData;
  const ethAddress = ethAddressFromSecpPublicKey({ x: publicKeyX, y: publicKeyY });
  console.log(`  enclave: eth=${ethAddress} secp256k1X=${publicKeyX.toString()}`);

  archiveAttestation(attestation, ethAddress.toString(), computeAttestationUserData(userData));

  // The fleet runs one EIF, so the live attestation's PCR0 must equal the locally-measured one the
  // deploy staged (and 04-register approved). A mismatch means the host is running different bytes.
  // Local has no staged measurement (the enclave runs wherever the dev points the URL).
  const pcr0Hash = getPcr0Hash(attestation);
  if (env !== 'local') {
    const expectedPcr0Hex = await state.getPcr0();
    if (!expectedPcr0Hex) {
      throw new Error(`register_instance: no pcr0 in SSM for '${version}'. Run 03-enclave-fleet first.`);
    }
    const actualPcr0 = getPcr0(attestation);
    if (!Buffer.from(expectedPcr0Hex.replace(/^0x/, ''), 'hex').equals(actualPcr0)) {
      throw new Error(
        `register_instance: attestation PCR0 0x${actualPcr0.toString('hex')} does not match the deploy-time ` +
          `measurement ${expectedPcr0Hex} for '${version}'.`,
      );
    }
  }
  if (!(await portal.isPcr0Approved(pcr0Hash))) {
    throw new Error(
      'register_instance: PCR0 not in the portal allow-list. Run 04-register first — it approves the ' +
        'locally-measured PCR0 (owner op) before raising fleet capacity.',
    );
  }

  const existingBinding = await portal.getTeeBinding(ethAddress);
  let messageKey: Fr;
  let leafIndex: bigint;

  if (!existingBinding.pcr0Hash.isZero()) {
    console.log(`Enclave ${ethAddress} already bound on L1; resuming.`);
    if (!publicKeyX.equals(existingBinding.keys.pubKeyX) || !publicKeyY.equals(existingBinding.keys.pubKeyY)) {
      throw new Error(
        `On-chain binding for ${ethAddress} has different signing keys than the live enclave attestation — ` +
          'the address collided with a stale binding, which should be impossible. Refusing to consume it.',
      );
    }
    const prior = await portal.getTeeAddedEventOnChain(
      ethAddress,
      opts.registrationBlock !== undefined ? { fromBlock: opts.registrationBlock } : {},
    );
    if (!prior) {
      throw new Error(
        `Enclave ${ethAddress} is registered on L1 but no TEEAdded log was found in the scanned range. ` +
          'Pass --registration-block <n> to widen the search.',
      );
    }
    messageKey = prior.messageKey;
    leafIndex = prior.leafIndex;
    console.log(`  recovered leafIndex=${leafIndex} messageKey=${messageKey.toString()}`);
  } else {
    await opts.l1Lock?.acquire(l1Client.account.address);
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

      const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(attestation);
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
      const {
        txHash,
        receipt,
        event: teeAddedEvent,
      } = await expectL1Success(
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
      if (!teeAddedEvent) {
        throw new Error('Could not locate TEEAdded event in the L1 receipt.');
      }
      messageKey = teeAddedEvent.messageKey;
      leafIndex = teeAddedEvent.leafIndex;
      console.log(`  TEE added: leafIndex=${leafIndex} messageKey=${messageKey.toString()}`);
    } finally {
      await opts.l1Lock?.release();
    }
  }

  // The L2 contract takes each secp256k1 coordinate as (hi, lo) field pairs — big-endian halves —
  // matching the L1->L2 mirror message and the in-circuit [u128; 2] layout.
  const coords: SignerCoords = {
    xHi: Fr.fromBuffer(Buffer.concat([Buffer.alloc(16), publicKeyX.toBuffer().subarray(0, 16)])),
    xLo: Fr.fromBuffer(Buffer.concat([Buffer.alloc(16), publicKeyX.toBuffer().subarray(16, 32)])),
    yHi: Fr.fromBuffer(Buffer.concat([Buffer.alloc(16), publicKeyY.toBuffer().subarray(0, 16)])),
    yLo: Fr.fromBuffer(Buffer.concat([Buffer.alloc(16), publicKeyY.toBuffer().subarray(16, 32)])),
  };

  if (await isSignerApprovedOnL2(node, l2Token, coords)) {
    console.log('Signer already approved on L2; skipping L1->L2 wait + consume.');
  } else {
    console.log('Waiting for L1->L2 message to become consumable...');
    await driveUntilL1ToL2Ready(node, wallet, paymentMethod, messageKey, {
      timeoutSeconds: 10 * 60,
      selfDrive: profile.selfDrivesL2Blocks,
    });

    const sender = await getOperatorAccount(env, version, ctx);
    console.log(`Calling consume_signer_registration on L2 (real proof, ~10s)...`);
    const consumeReceipt = await l2Token.methods
      .consume_signer_registration(coords.xHi, coords.xLo, coords.yHi, coords.yLo, new Fr(leafIndex))
      .send({ from: sender.address, fee: { paymentMethod } });
    console.log(`  consume tx: ${consumeReceipt.receipt.txHash.toString()}`);
  }

  return { ethAddress: ethAddress.toString() };
}

/** Rebuild the version's operator account from its SSM pin. Never touches `.accounts/` (the Lambda
 *  filesystem is read-only outside /tmp), so it works identically on a dev box and in the Lambda.
 *  Local keeps the `deployer` alias so iteration doesn't disturb existing `.accounts/` state. */
async function getOperatorAccount(env: DeployEnv, version: string, ctx: ScriptContext): Promise<AccountManager> {
  if (env === 'local') {
    return getOrCreateAccount('deployer', ctx.wallet, ctx.paymentMethod);
  }
  const [address, secretPair] = await Promise.all([
    readDevL2AccountAddress(env, version, 'operator'),
    readDevL2AccountSecret(env, version, 'operator'),
  ]);
  if (!address || !secretPair) {
    throw new Error(
      `register_instance: no operator-${version} account in SSM. 04-register provisions it (ensure_l2_account) ` +
        'before any instance registration runs.',
    );
  }
  const secret = Fr.fromHexString(secretPair.secret);
  const account = await ctx.wallet.createSchnorrAccount(
    secret,
    Fr.fromHexString(secretPair.salt),
    deriveSchnorrSigningKey(secret),
  );
  await ensureAccountDeployed(`operator-${version}`, account, ctx.wallet, ctx.paymentMethod);
  return account;
}

/** Whether the signer is already in the L2 token's public `approved_signers` map — i.e. a prior
 *  run's consume already landed. Key mirrors the contract: `poseidon2_hash([x_hi, x_lo, y_hi, y_lo])`. */
async function isSignerApprovedOnL2(
  node: ScriptContext['node'],
  l2Token: ScriptContext['l2Token'],
  coords: SignerCoords,
): Promise<boolean> {
  const mapSlot = l2Token.artifact.storageLayout['approved_signers']?.slot;
  if (mapSlot === undefined) {
    return false;
  }
  const key = await poseidon2Hash([coords.xHi, coords.xLo, coords.yHi, coords.yLo]);
  const slot = await deriveStorageSlotInMap(mapSlot, key);
  const value = await node.getPublicStorageAt('latest', l2Token.address, slot);
  return !value.isZero();
}

/** Best-effort audit archive of the COSE doc + expected user_data (the Lambda points this at /tmp). */
function archiveAttestation(attestation: Buffer, tag: string, expectedUserData: Buffer): void {
  try {
    mkdirSync(ATTESTATIONS_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    writeFileSync(join(ATTESTATIONS_DIR, `${stamp}-${tag.toLowerCase()}.cose`), attestation);
    writeFileSync(join(ATTESTATIONS_DIR, `${stamp}-${tag.toLowerCase()}.expected_user_data.bin`), expectedUserData);
  } catch (err) {
    console.warn(`  (attestation archive skipped: ${(err as Error).message})`);
  }
}
