import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import { Buffer32 } from '@aztec/foundation/buffer';

import { NitroValidatorAbi } from '@oxide/l1-contracts';
import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';
import { getCertStagingEntries } from '@oxide/tee-attestation/cabundle.js';
import { getPcr0Hash } from '@oxide/tee-attestation/pcr0.js';
import { buildAttestationUserData } from '@oxide/tee/attestation.js';

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Hex, getContract } from 'viem';

import * as env from '../lib/env.js';
import { getOrCreateAccount, setupContext } from '../lib/setup.js';
import { buildBridgeContext, enclaveUrlFromEnv } from '../lib/tee.js';

const ATTESTATIONS_DIR = process.env.TEE_ATTESTATION_DIR ?? '.attestations';

async function main() {
  const nitroValidatorAddress = env.nitroValidatorAddress();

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
  // Step 3: allowlist PCR0, stage Nitro CA intermediates one tx at a time, split the COSE_Sign1 doc
  // into `(tbs, signature)` via the validator's pure-view `decodeAttestationTbs`, and call
  // `portal.registerTee`. The final call still re-validates the cert chain, but the expensive CA
  // cert metadata is already cached in the cert manager.
  // ──────────────────────────────────────────────────────────────────────
  const pcr0Hash = getPcr0Hash(attested.attestation);

  console.log('Approving PCR0 on the portal...');
  await portal.setApprovedTeePcr0(pcr0Hash, true, { waitForReceipt: true });

  const { ca: caStagingEntries, client: leafStagingEntry } = getCertStagingEntries(attested.attestation);
  console.log(
    `Staging Nitro certs (${caStagingEntries.length} CA intermediate${caStagingEntries.length === 1 ? '' : 's'} + 1 leaf)...`,
  );
  for (let i = 0; i < caStagingEntries.length; i++) {
    const { cert, parentCertHash } = caStagingEntries[i];
    const { txHash } = await portal.verifyTeeCACert(cert, parentCertHash, { waitForReceipt: true });
    console.log(`  intermediate[${i}] staged (parent=${parentCertHash.toString()} tx=${txHash})`);
  }
  {
    const { cert, parentCertHash } = leafStagingEntry;
    const { txHash } = await portal.verifyTeeClientCert(cert, parentCertHash, { waitForReceipt: true });
    console.log(`  leaf staged (parent=${parentCertHash.toString()} tx=${txHash})`);
  }

  console.log('Splitting attestation COSE_Sign1 into (tbs, signature) via NitroValidator...');
  const nitroValidator = getContract({
    address: nitroValidatorAddress,
    abi: NitroValidatorAbi,
    client: l1Client,
  });
  const [tbsHex, signatureHex] = await nitroValidator.read.decodeAttestationTbs([
    `0x${attested.attestation.toString('hex')}`,
  ]);
  const attestationTbs = Buffer.from((tbsHex as Hex).slice(2), 'hex');
  const signature = Buffer.from((signatureHex as Hex).slice(2), 'hex');

  console.log('Calling portal.registerTee on L1...');
  const {
    txHash,
    receipt,
    event: teeAddedEvent,
  } = await portal.registerTee(
    attestationTbs,
    signature,
    signer.publicKey.x,
    signer.publicKey.y,
    signer.ethAddress,
    Buffer32.fromBuffer(attested.encryptionPublicKey),
    { waitForReceipt: true },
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
