import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { Buffer32 } from '@aztec/foundation/buffer';

import type { ContractWriteResult } from '@oxide/l1-contracts';
import { decodeAttestationTbs } from '@oxide/tee-attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/tee-attestation/cabundle.js';
import { getPcr0Hash } from '@oxide/tee-attestation/pcr0.js';
import { buildAttestationUserData } from '@oxide/tee/attestation.js';
import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Wrap an L1 write that was made with `{ waitForReceipt: true }` and throw if the tx reverted on
 * chain. viem's `waitForTransactionReceipt` returns a receipt for both success and revert — it
 * only throws when the tx never lands. Without this check a revert (e.g. `parent cert unverified`,
 * `invalid sig`, `expected client cert, not CA`) would be silently swallowed and we'd march on to
 * the next staging tx with broken state.
 */
async function expectL1Success<T extends ContractWriteResult>(label: string, call: Promise<T>): Promise<T> {
  const result = await call;
  const status = result.receipt?.status;
  if (status !== 'success') {
    throw new Error(`L1 ${label} reverted (tx=${result.txHash}, status=${status ?? 'no receipt'})`);
  }
  return result;
}

import { getOrCreateAccount, setupContext } from '../lib/setup.js';
import { buildBridgeContext, enclaveUrlFromEnv } from '../lib/tee.js';

const ATTESTATIONS_DIR = process.env.TEE_ATTESTATION_DIR ?? '.attestations';

async function main() {
  // ──────────────────────────────────────────────────────────────────────
  // Step 1: connect — operator + enclave. `buildBridgeContext` cross-checks
  // the env's L1_CHAIN_ID/ROLLUP_VERSION against the connected node so a
  // mismatched AZTEC_NODE_URL is caught before we hit L1.
  // ──────────────────────────────────────────────────────────────────────
  const { l1Client, node, portal, wallet, paymentMethod, l2Token } = await setupContext({
    l1: true,
    portal: true,
    l2Token: true,
  });
  console.log(`L1 sender (portal owner): ${l1Client.account.address}`);

  const url = enclaveUrlFromEnv();
  console.log(`Enclave URL: ${url}`);

  const bridgeContext = await buildBridgeContext(node);

  // bridgeContext: getAttestation() runs the user_data binding check (rejects a tampered
  // encryption pubkey before we ever trust the keys we're about to register on L1).
  const signer = new RemoteTeeSigner(url, bridgeContext);

  // ──────────────────────────────────────────────────────────────────────
  // Step 2: fetch boot (publicKeys, attestation). The bridge context is baked into the enclave
  // image and therefore committed by PCR0. The Nitro user_data separately binds the exact
  // gx/gy + eth address + X25519 key tuple we are about to register.
  // ──────────────────────────────────────────────────────────────────────
  console.log('Fetching boot attestation from enclave...');
  const attested = await signer.getAttestation();

  const expectedUserData = buildAttestationUserData(signer.publicKey, signer.ethAddress, attested.encryptionPublicKey);
  console.log(
    `  enclave keys:     eth=${signer.ethAddress} grumpkinX=${signer.publicKey.x} grumpkinY=${signer.publicKey.y}`,
  );
  console.log(`  encryption pubkey: 0x${attested.encryptionPublicKey.toString('hex')}`);
  console.log(`  expected userData: 0x${expectedUserData.toString('hex')}`);
  console.log(`  attestation bytes: ${attested.attestation.length}`);

  // Archive the COSE_Sign1 doc + computed user_data side-by-side. Off-chain audit step:
  // operator runs an external tool (e.g. AWS nitro-attestation verifier) against the .cose
  // file to confirm signature, PCR allowlist, and that the embedded user_data equals
  // expected.bin before relying on these keys.
  mkdirSync(ATTESTATIONS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tag = signer.ethAddress.toString().toLowerCase();
  const cosePath = join(ATTESTATIONS_DIR, `${stamp}-${tag}.cose`);
  const expectedPath = join(ATTESTATIONS_DIR, `${stamp}-${tag}.expected_user_data.bin`);
  writeFileSync(cosePath, attested.attestation);
  writeFileSync(expectedPath, expectedUserData);
  console.log(`  archived attestation -> ${cosePath}`);
  console.log(`  archived expected user_data -> ${expectedPath}`);

  // ──────────────────────────────────────────────────────────────────────
  // Step 3: allowlist PCR0, then stage everything `registerTee` would otherwise do inline. Under
  // EIP-7883 (osaka) the COSE-Sign1 SHA-384 + ECDSA-P384 don't fit in one tx alongside the rest
  // of `registerTee`, so we split them across two staging calls (`verifyTeeAttestationHash` +
  // `verifyTeeAttestationSig`) after the cert-chain staging. With all four caches populated, the
  // final `registerTee` is just CBOR parsing + storage writes (~500k gas).
  // ──────────────────────────────────────────────────────────────────────
  const pcr0Hash = getPcr0Hash(attested.attestation);

  console.log('Approving PCR0 on the portal...');
  await expectL1Success('setApprovedTeePcr0', portal.setApprovedTeePcr0(pcr0Hash, true, { waitForReceipt: true }));

  const {
    ca: caStagingEntries,
    client: leafStagingEntry,
    leafCertHash,
  } = getCertStagingEntries(attested.attestation);
  console.log(
    `Staging Nitro certs (${caStagingEntries.length} CA intermediate${caStagingEntries.length === 1 ? '' : 's'} + 1 leaf)...`,
  );
  for (let i = 0; i < caStagingEntries.length; i++) {
    const { cert, parentCertHash } = caStagingEntries[i];
    const { txHash } = await expectL1Success(
      `verifyTeeCACert[${i}]`,
      portal.verifyTeeCACert(cert, parentCertHash, { waitForReceipt: true }),
    );
    console.log(`  intermediate[${i}] staged (parent=${parentCertHash.toString()} tx=${txHash})`);
  }
  {
    const { cert, parentCertHash } = leafStagingEntry;
    const { txHash } = await expectL1Success(
      'verifyTeeClientCert',
      portal.verifyTeeClientCert(cert, parentCertHash, { waitForReceipt: true }),
    );
    console.log(`  leaf staged (parent=${parentCertHash.toString()} tx=${txHash}, leafHash=${leafCertHash.toString()})`);
  }

  // Split the COSE_Sign1 doc into (Sig_structure bytes, signature) and pre-compute the staging
  // map key. Pure-TS port of `NitroValidator.decodeAttestationTbs` — no need to round-trip to L1.
  const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(attested.attestation);

  // ──────────────────────────────────────────────────────────────────────
  // Stage the COSE-Sign1 verify in two txs so each fits under the osaka ~16.78M per-tx limit:
  //   1. `verifyTeeAttestationHash(tbs)` caches SHA-384(tbs).
  //   2. `verifyTeeAttestationSig(tbsKeccak, sig, leafCertHash)` verifies the ECDSA against the
  //      cached leaf pubkey + cached SHA-384, and binds tbsKeccak → leafCertHash so
  //      `validateAttestation` only short-circuits when the staged leaf matches the leaf cert
  //      embedded in the TBS (the binding prevents a holder of any AWS-chained leaf key from
  //      forging a bypass with a different enclave's cert embedded in the TBS).
  // ──────────────────────────────────────────────────────────────────────
  console.log('Staging COSE-Sign1 verify (SHA-384, then ECDSA)...');
  {
    const { txHash } = await expectL1Success(
      'verifyTeeAttestationHash',
      portal.verifyTeeAttestationHash(attestationTbs, { waitForReceipt: true }),
    );
    console.log(`  attestation SHA-384 staged (tbsKeccak=${attestationTbsKeccak.toString()} tx=${txHash})`);
  }
  {
    const { txHash } = await expectL1Success(
      'verifyTeeAttestationSig',
      portal.verifyTeeAttestationSig(attestationTbsKeccak, signature, leafCertHash, { waitForReceipt: true }),
    );
    console.log(`  attestation signature staged (tx=${txHash})`);
  }

  console.log('Calling portal.registerTee on L1...');
  const {
    txHash,
    receipt,
    event: teeAddedEvent,
  } = await expectL1Success(
    'registerTee',
    portal.registerTee(
      attestationTbs,
      signature,
      signer.publicKey.x,
      signer.publicKey.y,
      signer.ethAddress,
      Buffer32.fromBuffer(attested.encryptionPublicKey),
      { waitForReceipt: true },
    ),
  );
  console.log(`  registerTee tx: ${txHash} (block ${receipt!.blockNumber})`);
  if (!teeAddedEvent) {
    throw new Error('Could not locate TEEAdded event in the L1 receipt.');
  }
  const messageKey = teeAddedEvent.messageKey;
  const leafIndex = teeAddedEvent.leafIndex;
  console.log(`  TEE added: leafIndex=${leafIndex} messageKey=${messageKey.toString()}`);

  // ──────────────────────────────────────────────────────────────────────
  // Step 4: wait for the L1->L2 message to be consumable on L2.
  // ──────────────────────────────────────────────────────────────────────
  console.log('Waiting for L1->L2 message to become consumable...');
  await waitForL1ToL2MessageReady(node, messageKey, { timeoutSeconds: 30 * 60 });
  console.log('  ready.');

  // ──────────────────────────────────────────────────────────────────────
  // Step 5: load/deploy the deployer alias and call consume_signer_registration.
  // ──────────────────────────────────────────────────────────────────────
  const deployer = await getOrCreateAccount('deployer', wallet, paymentMethod);

  console.log('Calling consume_signer_registration on L2 (sponsored fee, real proof, ~10s)...');
  const consumeReceipt = await l2Token.methods
    .consume_signer_registration(
      EthAddress.fromString(signer.ethAddress.toString()),
      signer.publicKey.x,
      signer.publicKey.y,
      new Fr(leafIndex),
    )
    .send({ from: deployer.address, fee: { paymentMethod } });
  console.log(
    `  consume tx: ${consumeReceipt.receipt.txHash.toString()} (block ${consumeReceipt.receipt.blockNumber})`,
  );

  // ──────────────────────────────────────────────────────────────────────
  // Output
  // ──────────────────────────────────────────────────────────────────────
  console.log('');
  console.log(`Done. Ops scripts will reach the enclave at ${url} via the same env var.`);
  console.log(`Attestation lives at ${cosePath}.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
