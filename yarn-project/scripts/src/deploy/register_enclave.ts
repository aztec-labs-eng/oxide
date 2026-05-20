import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';

import type { ContractWriteResult } from '@oxide/l1-contracts';
import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';
import { decodeAttestationTbs } from '@oxide/tee-attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/tee-attestation/cabundle.js';
import { getPcr0Hash } from '@oxide/tee-attestation/pcr0.js';
import { computeAttestationUserData } from '@oxide/tee-attestation/user_data.js';

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { hydrateProcessEnvForDev, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { shouldRenounceOwnershipAfterRegistration } from '../lib/renounce.js';
import { getOrCreateAccount, setupContext } from '../lib/setup.js';
import { enclaveUrlFromEnv } from '../lib/tee.js';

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

const ATTESTATIONS_DIR = process.env.TEE_ATTESTATION_DIR ?? '.attestations';

/** Operator account alias used on L2 by the cd-dev path. Distinct from `deployer` so the two
 *  roles don't share key material. Local dev still uses `deployer` to avoid disturbing existing
 *  `.accounts/` state on developer boxes. */
const DEV_OPERATOR_ALIAS = 'operator';
const LOCAL_DEPLOYER_ALIAS = 'deployer';

async function main() {
  const env = parseEnvFlag(process.argv);
  const portalAddressOverride = parseStringFlag(process.argv, 'portal');

  if (env === 'dev') {
    console.log('--env dev: hydrating L1/L2 config from SSM + Secrets Manager...');
    await hydrateProcessEnvForDev();
  } else if (env !== 'local') {
    throw new Error(`register_enclave: unsupported env ${env}`);
  }

  // `--portal 0x…` takes precedence over the env var so the cd-dev deploy-bridge → register-enclave
  // handoff doesn't have to mutate process.env between steps. Falls back to PORTAL_ADDRESS for the
  // local-dev path.
  if (portalAddressOverride) {
    process.env.PORTAL_ADDRESS = portalAddressOverride;
    console.log(`Using portal address from --portal: ${portalAddressOverride}`);
  }

  // ──────────────────────────────────────────────────────────────────────
  // Step 1: set up the L1 client + portal handle. This script bootstraps the binding rather
  // than consuming one, so it can't use `RemoteTeeSigner.connect` (whose binding check would
  // fail). Subsequent steps fetch the enclave attestation via the static `getAttestation` and
  // work directly off the returned `AttestationData`.
  // ──────────────────────────────────────────────────────────────────────
  const { l1Client, node, portal, wallet, paymentMethod, l2Token } = await setupContext({
    l1: true,
    portal: true,
    l2Token: true,
  });
  console.log(`L1 sender (portal owner): ${l1Client.account.address}`);

  const url = enclaveUrlFromEnv();
  console.log(`Enclave URL: ${url}`);

  // ──────────────────────────────────────────────────────────────────────
  // Step 2: fetch boot (publicKeys, attestation). The bridge context is baked into the enclave
  // image and therefore committed by PCR0. The Nitro user_data separately binds the exact
  // gx/gy + eth address + X25519 key tuple we are about to register.
  // ──────────────────────────────────────────────────────────────────────
  console.log('Fetching boot attestation from enclave...');
  const { attestation, userData } = await RemoteTeeSigner.getAttestation(url);
  const { publicKeyX, publicKeyY, ethAddress, encryptionPublicKey } = userData;
  const expectedUserData = computeAttestationUserData(userData);
  console.log(`  enclave keys:     eth=${ethAddress} grumpkinX=${publicKeyX} grumpkinY=${publicKeyY}`);
  console.log(`  encryption pubkey: 0x${encryptionPublicKey.toString()}`);
  console.log(`  expected userData: 0x${expectedUserData.toString('hex')}`);
  console.log(`  attestation bytes: ${attestation.length}`);

  // Archive the COSE_Sign1 doc + computed user_data side-by-side. Off-chain audit step:
  // operator runs an external tool (e.g. AWS nitro-attestation verifier) against the .cose
  // file to confirm signature, PCR allowlist, and that the embedded user_data equals
  // expected.bin before relying on these keys.
  mkdirSync(ATTESTATIONS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tag = ethAddress.toString().toLowerCase();
  const cosePath = join(ATTESTATIONS_DIR, `${stamp}-${tag}.cose`);
  const expectedUserDataPath = join(ATTESTATIONS_DIR, `${stamp}-${tag}.expected_user_data.bin`);
  writeFileSync(cosePath, attestation);
  writeFileSync(expectedUserDataPath, expectedUserData);
  console.log(`  archived attestation -> ${cosePath}`);
  console.log(`  archived expected user_data -> ${expectedUserDataPath}`);

  // ──────────────────────────────────────────────────────────────────────
  // Step 3: allowlist PCR0, then stage everything `registerTee` would otherwise do inline. Under
  // EIP-7883 (osaka) the COSE-Sign1 SHA-384 + ECDSA-P384 don't fit in one tx alongside the rest
  // of `registerTee`, so we split them across two staging calls (`verifyTeeAttestationHash` +
  // `verifyTeeAttestationSig`) after the cert-chain staging. With all four caches populated, the
  // final `registerTee` is just CBOR parsing + storage writes (~500k gas).
  // ──────────────────────────────────────────────────────────────────────
  const pcr0Hash = getPcr0Hash(attestation);

  // `setApprovedTeePcr0` is the portal-owner allowlist call. For `--env dev` it's still the deployer
  // EOA (cd-dev's bridge-deployer-key), so we run it inline. Staging/prod will move this behind a
  // multisig in a future env; the explicit guard makes that boundary easy to spot.
  if (env === 'dev' || env === 'local') {
    console.log('Approving PCR0 on the portal...');
    await expectL1Success('setApprovedTeePcr0', portal.setApprovedTeePcr0(pcr0Hash, true, { waitForReceipt: true }));
  } else {
    throw new Error(`register_enclave: setApprovedTeePcr0 path not wired for env=${env}`);
  }

  const { ca: caStagingEntries, client: leafStagingEntry, leafCertHash } = getCertStagingEntries(attestation);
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
    console.log(
      `  leaf staged (parent=${parentCertHash.toString()} tx=${txHash}, leafHash=${leafCertHash.toString()})`,
    );
  }

  // Split the COSE_Sign1 doc into (Sig_structure bytes, signature) and pre-compute the staging
  // map key. Pure-TS port of `NitroValidator.decodeAttestationTbs` — no need to round-trip to L1.
  const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(attestation);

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
    portal.registerTee(attestationTbs, signature, publicKeyX, publicKeyY, ethAddress, encryptionPublicKey, {
      waitForReceipt: true,
    }),
  );
  console.log(`  registerTee tx: ${txHash} (block ${receipt!.blockNumber})`);
  if (receipt!.status !== 'success') {
    // The tx mined but reverted. Re-simulate against the receipt's block (same state we landed in)
    // so viem can decode the custom error selector into a useful name like `StaleTEEAttestation` or
    // `AlreadyRegistered`. `simulateContract` throws `ContractFunctionExecutionError` whose `cause`
    // carries the decoded `errorName` plus `args`.
    const writeContract = portal.getWriteContract();
    try {
      await writeContract.simulate.registerTee(
        [
          `0x${attestationTbs.toString('hex')}`,
          `0x${signature.toString('hex')}`,
          publicKeyX.toString(),
          publicKeyY.toString(),
          ethAddress.toString(),
          encryptionPublicKey.toString(),
        ],
        { blockNumber: receipt!.blockNumber },
      );
    } catch (e) {
      // Surface the decoded reason at the top of the message, then re-throw the viem error chain
      // so the operator can still see the full trace if they want it.
      throw new Error(`registerTee reverted on-chain: ${(e as Error).message}\n  tx: ${txHash}`);
    }
    throw new Error(`registerTee reverted but re-simulation succeeded — possible race / state drift. tx: ${txHash}`);
  }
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
  // Step 5: load/deploy the L2 sender alias and call consume_signer_registration.
  //
  // cd-dev uses the cached `operator` alias (seeded by `ensure_l2_account` earlier in the same job)
  // so the L2-side note-tag index stays stable across releases. Local dev sticks with the existing
  // `deployer` alias to avoid disturbing existing `.accounts/` state on developer boxes.
  // ──────────────────────────────────────────────────────────────────────
  const senderAlias = env === 'dev' ? DEV_OPERATOR_ALIAS : LOCAL_DEPLOYER_ALIAS;
  const sender = await getOrCreateAccount(senderAlias, wallet, paymentMethod);

  console.log(`Calling consume_signer_registration on L2 as ${senderAlias} (sponsored fee, real proof, ~10s)...`);
  const consumeReceipt = await l2Token.methods
    .consume_signer_registration(
      EthAddress.fromString(ethAddress.toString()),
      publicKeyX,
      publicKeyY,
      new Fr(leafIndex),
    )
    .send({ from: sender.address, fee: { paymentMethod } });
  console.log(
    `  consume tx: ${consumeReceipt.receipt.txHash.toString()} (block ${consumeReceipt.receipt.blockNumber})`,
  );

  // ──────────────────────────────────────────────────────────────────────
  // Step 6: finalize the owner. DESIGN.md models the portal owner as bootstrap-only — it approves
  // PCR0s during deployment, then renounces so the acceptable-image set is locked (and the owner's
  // emergency force-freeze power is given up). cd-dev deploys a fresh, disposable portal per
  // `dev-*` tag, so it renounces on every release and exercises the finalized-owner model
  // end-to-end. `--env local` is intentionally excluded: local-dev iterates against a persistent
  // portal, and renouncing would permanently brick `setApprovedTeePcr0` on it. Mirrors the
  // `setApprovedTeePcr0` env guard above.
  //
  // Nothing after PCR0 approval needs the owner — cert staging, attestation staging, `registerTee`,
  // and the L2 consume are all permissionless — so renouncing here, last, locks the portal without
  // stranding any later step. Renounce is irreversible, so it must only run on a fully-successful
  // registration: every preceding L1 write goes through `expectL1Success`, `waitForL1ToL2MessageReady`
  // throws on timeout, and the L2 consume `.send(...)` throws on revert by default — so any failure
  // aborts the script before this point rather than renouncing on a half-finished registration.
  // ──────────────────────────────────────────────────────────────────────
  if (shouldRenounceOwnershipAfterRegistration(env)) {
    console.log('Renouncing portal ownership (finalizing the approved-PCR0 set)...');
    await expectL1Success('renounceOwnership', portal.renounceOwnership({ waitForReceipt: true }));
    console.log(`  ownership renounced; owner is now the zero address.`);
  } else {
    console.log(`Skipping ownership renounce for --env ${env} (persistent portal stays owner-managed).`);
  }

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
