import { EthAddress } from '@aztec/aztec.js/addresses';
import type { Contract } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { keccak256 } from '@aztec/foundation/crypto/keccak';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { deriveStorageSlotInMap } from '@aztec/stdlib/hash';

import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { getPcr0, getPcr0Hash } from '@oxide/oxide-lib/attestation/pcr0.js';
import { computeAttestationUserData } from '@oxide/oxide-lib/attestation/user_data.js';
import type { SecpPublicKey } from '@oxide/oxide-lib/types.js';

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { hydrateProcessEnvFor, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { expectL1Success } from '../lib/l1_tx.js';
import { getOrCreateAccount, setupContext } from '../lib/setup.js';
import { VersionState } from '../lib/state.js';
import { enclaveUrlFromEnv } from '../lib/tee.js';
import { driveUntilL1ToL2Ready } from '../lib/wait_l1_to_l2.js';
import type { StepOpts } from './cli_args.js';

const ATTESTATIONS_DIR = process.env.TEE_ATTESTATION_DIR ?? '.attestations';

/** Mirror `TEEPortal.sol::registerTee`'s on-chain derivation of the enclave's L1 eth address from
 *  its secp256k1 signing pubkey. The on-chain storage key for the registration binding is exactly
 *  this value, so logs and on-disk attestation artifacts must use the same address. */
function ethAddressFromSecpPublicKey(publicKey: SecpPublicKey): EthAddress {
  const hash = keccak256(Buffer.concat([publicKey.x.toBuffer(), publicKey.y.toBuffer()]));
  return new EthAddress(hash.subarray(12));
}

/** Local-dev L2 sender alias. Distinct from `deployer` would disturb existing `.accounts/` state on
 *  developer boxes, so local keeps using `deployer`. The dev path uses a version-scoped `operator-<version>`
 *  (seeded by ensure_l2_account) so two versions never share L2 key material. */
const LOCAL_DEPLOYER_ALIAS = 'deployer';

/** A secp256k1 coordinate as the (hi, lo) field pair the L2 contract + its `approved_signers` key use. */
interface SignerCoords {
  xHi: Fr;
  xLo: Fr;
  yHi: Fr;
  yLo: Fr;
}

/**
 * Whether the L2 token already has this signer in its public `approved_signers` map — i.e. the
 * registration's L1->L2 message was already consumed on L2. Lets a resumed run skip a consume that
 * already landed: re-consuming would revert on the nullified message, and `waitForL1ToL2MessageReady`
 * would otherwise spin forever since the consumed message is no longer pending. The map key mirrors
 * the contract: `poseidon2_hash([x_hi, x_lo, y_hi, y_lo])`.
 */
async function isSignerApprovedOnL2(node: AztecNode, l2Token: Contract, coords: SignerCoords): Promise<boolean> {
  const mapSlot = l2Token.artifact.storageLayout['approved_signers']?.slot;
  if (mapSlot === undefined) {
    return false;
  }
  const key = await poseidon2Hash([coords.xHi, coords.xLo, coords.yHi, coords.yLo]);
  const slot = await deriveStorageSlotInMap(mapSlot, key);
  const value = await node.getPublicStorageAt('latest', l2Token.address, slot);
  return !value.isZero();
}

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const portalAddressOverride = parseStringFlag(process.argv, 'portal');
  // Optional search floor for the resume path's TEEAdded log scan, when the registration block is
  // known (handy if the enclave registered well outside the default lookback window).
  const registrationBlockFlag = parseStringFlag(process.argv, 'registration-block');
  const registrationBlock = registrationBlockFlag !== undefined ? BigInt(registrationBlockFlag) : undefined;

  if (env === 'dev' || env === 'mitch') {
    if (!version) {
      throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
    }
    console.log(`--env ${env}: hydrating version '${version}' config from SSM + Secrets Manager...`);
    await hydrateProcessEnvFor(env, version);
  } else if (env !== 'local') {
    throw new Error(`register_enclave: unsupported env ${env}`);
  }

  // `--portal 0x…` takes precedence over the env var, for one-off local debugging. The dev path
  // resolves PORTAL_ADDRESS from /oxide/<env>/versions/<version>/portal via the hydrate above, so no
  // address threading is needed.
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
  // Step 2: fetch boot (publicKeys, attestation). The portal context is baked into the enclave
  // image and therefore committed by PCR0. The Nitro user_data separately binds the exact
  // gx/gy + eth address + P-256 encryption key tuple we are about to register.
  // ──────────────────────────────────────────────────────────────────────
  console.log('Fetching boot attestation from enclave...');
  const { attestation, userData } = await RemoteTeeSigner.getAttestation(url);
  const { publicKeyX, publicKeyY, encPubKeyX, encPubKeyY } = userData;
  // L1 derives the enclave's eth address from `(publicKeyX || publicKeyY)` at registration time,
  // so we don't pass it in. Mirror the same derivation locally so logs / on-disk artifacts use the
  // same identifier the portal binding will be keyed by.
  const ethAddress = ethAddressFromSecpPublicKey({ x: publicKeyX, y: publicKeyY });
  const expectedUserData = computeAttestationUserData(userData);
  console.log(
    `  enclave keys:     eth=${ethAddress} secp256k1X=0x${publicKeyX.toString()} secp256k1Y=0x${publicKeyY.toString()}`,
  );
  console.log(`  encryption pubkey: X=0x${encPubKeyX.toString()} Y=0x${encPubKeyY.toString()}`);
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
  // Step 3: bind the enclave on L1, then recover the inbox message coordinates the L2 consume needs.
  //
  // A fresh enclave goes through the full path: allowlist PCR0, stage the cert chain + COSE-Sign1
  // verify, then `registerTee`. An enclave already bound on L1 — e.g. a prior run that landed
  // `registerTee` but not the L2 consume — takes the resume path instead: re-issuing `registerTee`
  // would revert `AlreadyRegistered`, so we read the historical `TEEAdded` event for the leafIndex +
  // messageKey and go straight to the consume. This makes the whole step idempotent / resumable.
  // ──────────────────────────────────────────────────────────────────────
  const pcr0Hash = getPcr0Hash(attestation);

  // Cross-check the attestation's PCR0 against the EIF-time measurement captured during host
  // staging (03-enclave wrote it to SSM at `/oxide/<env>/versions/<version>/pcr0`).
  if ((env === 'dev' || env === 'mitch') && version) {
    const expectedPcr0Hex = await VersionState.forEnv(env, version).getPcr0();
    if (!expectedPcr0Hex) {
      throw new Error(
        `register_enclave: no EIF-time pcr0 in SSM for version '${version}'. Run the 03-enclave step first.`,
      );
    }
    const expectedPcr0 = Buffer.from(expectedPcr0Hex.replace(/^0x/, ''), 'hex');
    const actualPcr0 = getPcr0(attestation);
    if (!expectedPcr0.equals(actualPcr0)) {
      throw new Error(
        `register_enclave: attestation PCR0 does not match the EIF-time measurement for '${version}'. ` +
          `Expected 0x${expectedPcr0.toString('hex')} (from describe-eif at host stage time), ` +
          `got 0x${actualPcr0.toString('hex')} (from the live attestation). `,
      );
    }
  }

  const existingBinding = await portal.getTeeBinding(ethAddress);

  let messageKey: Fr;
  let leafIndex: bigint;

  if (!existingBinding.pcr0Hash.isZero()) {
    console.log(`Enclave ${ethAddress} already bound on L1 (pcr0=${existingBinding.pcr0Hash.toString()}).`);

    // The bound keys must be the ones the live enclave just attested to — otherwise we'd consume a
    // registration for a different signing key than the enclave actually holds.
    if (!publicKeyX.equals(existingBinding.keys.pubKeyX) || !publicKeyY.equals(existingBinding.keys.pubKeyY)) {
      throw new Error(
        `On-chain binding for ${ethAddress} has different signing keys than the live enclave attestation. ` +
          'The portal is bound to a stale enclave — rebuild from a clean host (teardown + 03-enclave) rather than resuming.',
      );
    }

    // PCR0 was approved at registration; the allow-list is append-only, so a bound enclave's PCR0
    // is already present and re-approval is a no-op. Re-issue defensively in case registration
    // landed the binding but not the approval. Owner-only; idempotent.
    if (env === 'dev' || env === 'mitch' || env === 'local') {
      if (!(await portal.isPcr0Approved(pcr0Hash))) {
        console.log('  PCR0 not in the approved set; approving...');
        await expectL1Success('approveTeePcr0', portal.approveTeePcr0(pcr0Hash, { waitForReceipt: true }));
      }
    } else {
      throw new Error(`register_enclave: approveTeePcr0 path not wired for env=${env}`);
    }

    const prior = await portal.getTeeAddedEventOnChain(
      ethAddress,
      registrationBlock !== undefined ? { fromBlock: registrationBlock } : {},
    );
    if (!prior) {
      throw new Error(
        `Enclave ${ethAddress} is registered on L1 but no TEEAdded log was found in the scanned range. ` +
          'Pass --registration-block <n> (the block registerTee landed in) to widen the search.',
      );
    }
    messageKey = prior.messageKey;
    leafIndex = prior.leafIndex;
    console.log(
      `  Skipping cert/COSE staging + registerTee; recovered leafIndex=${leafIndex} messageKey=${messageKey.toString()}`,
    );
  } else {
    // ── Fresh registration. Under EIP-7883 (osaka) the COSE-Sign1 SHA-384 + ECDSA-P384 don't fit in
    // one tx alongside the rest of registerTee, so they split across two staging calls after the
    // cert-chain staging. With all four caches populated, the final registerTee is just CBOR parsing
    // + storage writes (~500k gas).

    // `approveTeePcr0` is the portal-owner allowlist call. For the AWS deploy envs (dev, mitch) it's
    // still the deployer EOA, so we run it inline. Staging/prod will move this behind a multisig in a
    // future env; the explicit guard makes that boundary easy to spot. Conditional on the PCR0 not
    // already being approved (mirrors the resume path): a teardown + fresh host at the same commit
    // yields the same PCR0, so this re-registration needs no owner call — which is what lets the
    // deploy flow renounce ownership at the end and still rebuild. cert-staging + registerTee below
    // are permissionless.
    if (env === 'dev' || env === 'mitch' || env === 'local') {
      if (!(await portal.isPcr0Approved(pcr0Hash))) {
        console.log('Approving PCR0 on the portal...');
        await expectL1Success('approveTeePcr0', portal.approveTeePcr0(pcr0Hash, { waitForReceipt: true }));
      } else {
        console.log('PCR0 already approved; skipping approveTeePcr0.');
      }
    } else {
      throw new Error(`register_enclave: approveTeePcr0 path not wired for env=${env}`);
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

    // ────────────────────────────────────────────────────────────────────
    // Stage the COSE-Sign1 verify in two txs so each fits under the osaka ~16.78M per-tx limit:
    //   1. `verifyTeeAttestationHash(tbs)` caches SHA-384(tbs).
    //   2. `verifyTeeAttestationSig(tbsKeccak, sig, leafCertHash)` verifies the ECDSA against the
    //      cached leaf pubkey + cached SHA-384, and binds tbsKeccak → leafCertHash so
    //      `validateAttestation` only short-circuits when the staged leaf matches the leaf cert
    //      embedded in the TBS (the binding prevents a holder of any AWS-chained leaf key from
    //      forging a bypass with a different enclave's cert embedded in the TBS).
    // ────────────────────────────────────────────────────────────────────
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
      portal.registerTee(attestationTbs, signature, publicKeyX, publicKeyY, encPubKeyX, encPubKeyY, {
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
            publicKeyX.toString() as `0x${string}`,
            publicKeyY.toString() as `0x${string}`,
            encPubKeyX.toString() as `0x${string}`,
            encPubKeyY.toString() as `0x${string}`,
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
    messageKey = teeAddedEvent.messageKey;
    leafIndex = teeAddedEvent.leafIndex;
    console.log(`  TEE added: leafIndex=${leafIndex} messageKey=${messageKey.toString()}`);
  }

  // The L2 contract takes each secp256k1 coordinate as a (hi, lo) field pair — big-endian halves
  // of the 32-byte coordinate — to match the on-wire shape used by the L1->L2 mirror message and
  // the in-circuit `[u128; 2]` layout that `k1_verify::safe_verify_signature` consumes.
  const coords: SignerCoords = {
    xHi: Fr.fromBuffer(Buffer.concat([Buffer.alloc(16), publicKeyX.toBuffer().subarray(0, 16)])),
    xLo: Fr.fromBuffer(Buffer.concat([Buffer.alloc(16), publicKeyX.toBuffer().subarray(16, 32)])),
    yHi: Fr.fromBuffer(Buffer.concat([Buffer.alloc(16), publicKeyY.toBuffer().subarray(0, 16)])),
    yLo: Fr.fromBuffer(Buffer.concat([Buffer.alloc(16), publicKeyY.toBuffer().subarray(16, 32)])),
  };

  // ──────────────────────────────────────────────────────────────────────
  // Steps 4-5: wait for the L1->L2 registration message, then consume it on L2.
  //
  // Skipped when the signer is already in the L2 token's `approved_signers` map — a prior run whose
  // consume landed but died before renouncing. Re-consuming would revert on the nullified message,
  // and the wait below would spin (the consumed message is no longer pending), so we fall straight
  // through to renounce. This makes the whole consume->renounce tail resumable.
  //
  // The AWS deploy envs (dev, mitch) use the version-scoped `operator-<version>` alias (seeded by
  // `ensure_l2_account` earlier in the same deploy) so the L2-side note-tag index stays stable across
  // re-runs and never collides with another version. Local dev sticks with the existing `deployer`
  // alias to avoid disturbing existing `.accounts/` state on developer boxes.
  // ──────────────────────────────────────────────────────────────────────
  if (await isSignerApprovedOnL2(node, l2Token, coords)) {
    console.log(
      'Signer already approved on L2 (registration message already consumed); skipping L1->L2 wait + consume.',
    );
  } else {
    console.log('Waiting for L1->L2 message to become consumable (self-driving filler blocks)...');
    await driveUntilL1ToL2Ready(node, wallet, paymentMethod, messageKey, { timeoutSeconds: 30 * 60 });
    console.log('  ready.');

    const senderAlias = env === 'dev' || env === 'mitch' ? `operator-${version}` : LOCAL_DEPLOYER_ALIAS;
    const sender = await getOrCreateAccount(senderAlias, wallet, paymentMethod);

    console.log(`Calling consume_signer_registration on L2 as ${senderAlias} (sponsored fee, real proof, ~10s)...`);
    const consumeReceipt = await l2Token.methods
      .consume_signer_registration(coords.xHi, coords.xLo, coords.yHi, coords.yLo, new Fr(leafIndex))
      .send({ from: sender.address, fee: { paymentMethod } });
    console.log(
      `  consume tx: ${consumeReceipt.receipt.txHash.toString()} (block ${consumeReceipt.receipt.blockNumber})`,
    );
  }

  // ──────────────────────────────────────────────────────────────────────
  // Step 6: renounce portal ownership to finalize the trust model.
  //
  // DESIGN.md models the portal owner as bootstrap-only — it approves PCR0(s) during deployment,
  // then renounces, locking the acceptable-image set (and giving up the emergency force-freeze).
  // If the host rebuilds, re-registration at an already-approved PCR0 (Step 3) needs no owner, and
  // cert-staging + registerTee are permissionless — so a teardown + fresh host at the same commit
  // still works post-renounce. A code/context change (new PCR0) on a renounced portal correctly
  // requires a fresh portal (i.e. a new version). Idempotent: skip if already renounced. `--env
  // local` keeps the owner so iteration against a persistent local portal isn't bricked.
  // ──────────────────────────────────────────────────────────────────────
  if (env !== 'local') {
    const currentOwner = await portal.getOwner();
    if (currentOwner.equals(EthAddress.fromString(l1Client.account.address))) {
      console.log('Renouncing portal ownership (finalizes the approved-PCR0 set)...');
      await expectL1Success('renounceOwnership', portal.renounceOwnership({ waitForReceipt: true }));
      console.log('  portal ownership renounced.');
    } else {
      console.log(`Portal ownership already renounced / not held by us (owner=${currentOwner}); skipping.`);
    }
  }

  // ──────────────────────────────────────────────────────────────────────
  // Output
  // ──────────────────────────────────────────────────────────────────────
  console.log('');
  console.log(`Done. Ops scripts will reach the enclave at ${url} via the same env var.`);
  console.log(`Attestation lives at ${cosePath}.`);
}

runAsScript(import.meta.url, run);
