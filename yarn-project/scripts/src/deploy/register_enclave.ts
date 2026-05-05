import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Contract } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';

import { buildAttestationUserData } from '@oxide/tee-enclave/attestation.js';
import { RemoteTeeSigner } from '@oxide/tee-enclave/remote_signer.js';

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Abi, type Hex, parseEventLogs } from 'viem';

import TEEPortalArtifact from '../../../../l1-contracts/out/TEEPortal.sol/TEEPortal.json' with { type: 'json' };
import assertedTokenJson from '../../../../noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedTokenContract.json' with { type: 'json' };
import * as env from '../lib/env.js';
import { getOrCreateAccount, setupContext } from '../lib/setup.js';
import { buildBridgeContext, enclaveTransportFromEnv } from '../lib/tee.js';

const ATTESTATIONS_DIR = process.env.TEE_ATTESTATION_DIR ?? '.attestations';

async function main() {
  const portalAddress = env.portalAddress();
  const l2TokenAddress = env.l2TokenAddress();

  // ──────────────────────────────────────────────────────────────────────
  // Step 1: connect — operator + enclave. `buildBridgeContext` cross-checks
  // the env's L1_CHAIN_ID/ROLLUP_VERSION against the connected node so a
  // mismatched AZTEC_NODE_URL is caught before we hit L1.
  // ──────────────────────────────────────────────────────────────────────
  const ctx = await setupContext({ l1: true });
  console.log(`L1 sender (portal owner): ${ctx.l1Client.account.address}`);

  const remote = enclaveTransportFromEnv();
  if (!remote) {
    throw new Error(
      'register_enclave needs a remote enclave transport: set TEE_ENCLAVE_VSOCK_CID (production) ' +
        'or TEE_ENCLAVE_TCP_HOST (local-dev against `yarn start:local`).',
    );
  }
  console.log(`Enclave transport: ${remote.label}`);

  const bridgeContext = await buildBridgeContext(ctx.node);

  // bridgeContext: getAttestation() runs the user_data binding check (rejects a tampered
  // encryption pubkey before we ever trust the keys we're about to register on L1).
  const signer = new RemoteTeeSigner(remote.transport, bridgeContext, { allowUnverifiedNitro: true });

  // ──────────────────────────────────────────────────────────────────────
  // Step 2: fetch boot (publicKeys, attestation). The enclave generated these against
  // the bridge context baked into its PCR0 at build time. Verify user_data matches
  // sha256(domain ‖ gx ‖ gy ‖ eth ‖ x25519Pk ‖ bridgeContext) for the bridge we expect before
  // trusting the keys, then verify PCR0 against the published EIF measurements out of band.
  // ──────────────────────────────────────────────────────────────────────
  console.log('Fetching boot attestation from enclave...');
  const attested = await signer.getAttestation();

  const expectedUserData = buildAttestationUserData(
    signer.publicKey,
    signer.ethAddress,
    attested.encryptionPublicKey,
    bridgeContext,
  );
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
  // Step 3: addTee on L1 + decode TeeAdded event.
  // ──────────────────────────────────────────────────────────────────────
  console.log('Calling portal.addTee on L1...');
  const txHash = await ctx.l1Client.writeContract({
    address: portalAddress,
    abi: TEEPortalArtifact.abi,
    functionName: 'addTee',
    args: [
      signer.ethAddress.toString() as Hex,
      `0x${signer.publicKey.x.toBuffer().toString('hex')}` as Hex,
      `0x${signer.publicKey.y.toBuffer().toString('hex')}` as Hex,
    ],
  });
  const receipt = await ctx.l1Client.waitForTransactionReceipt({ hash: txHash });
  console.log(`  addTee tx: ${txHash} (block ${receipt.blockNumber})`);

  const teeAddedEvent = parseEventLogs({
    abi: TEEPortalArtifact.abi as Abi,
    logs: receipt.logs,
    eventName: 'TeeAdded',
  }).find(e => e.address.toLowerCase() === portalAddress.toLowerCase());
  if (!teeAddedEvent) {
    throw new Error('Could not locate TeeAdded event in the L1 receipt.');
  }
  const { key: messageKeyHex, index: leafIndex } = teeAddedEvent.args as unknown as {
    tee: Hex;
    grumpkinX: Hex;
    grumpkinY: Hex;
    key: Hex;
    index: bigint;
  };
  const messageKey = Fr.fromHexString(messageKeyHex);
  console.log(`  TeeAdded: leafIndex=${leafIndex} messageKey=${messageKey.toString()}`);

  // ──────────────────────────────────────────────────────────────────────
  // Step 4: wait for the L1->L2 message to be consumable on L2.
  // ──────────────────────────────────────────────────────────────────────
  console.log('Waiting for L1->L2 message to become consumable...');
  await waitForL1ToL2MessageReady(ctx.node, messageKey, { timeoutSeconds: 30 * 60 });
  console.log('  ready.');

  // ──────────────────────────────────────────────────────────────────────
  // Step 5: load/deploy the deployer alias and call consume_signer_registration.
  // ──────────────────────────────────────────────────────────────────────
  const deployer = await getOrCreateAccount('deployer', ctx.wallet, ctx.paymentMethod);

  const assertedTokenArtifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  const l2TokenInstance = await ctx.node.getContract(l2TokenAddress);
  if (!l2TokenInstance) {
    throw new Error(`L2 token instance not registered at ${l2TokenAddress.toString()}`);
  }
  await ctx.wallet.registerContract(l2TokenInstance, assertedTokenArtifact);
  const l2Token = Contract.at(l2TokenAddress, assertedTokenArtifact, ctx.wallet);

  console.log('Calling consume_signer_registration on L2 (sponsored fee, real proof, ~10s)...');
  const consumeReceipt = await l2Token.methods
    .consume_signer_registration(
      EthAddress.fromString(signer.ethAddress.toString()),
      signer.publicKey.x,
      signer.publicKey.y,
      new Fr(leafIndex),
    )
    .send({ from: deployer.address, fee: { paymentMethod: ctx.paymentMethod } });
  console.log(
    `  consume tx: ${consumeReceipt.receipt.txHash.toString()} (block ${consumeReceipt.receipt.blockNumber})`,
  );

  // ──────────────────────────────────────────────────────────────────────
  // Output
  // ──────────────────────────────────────────────────────────────────────
  console.log('');
  console.log(`Done. Ops scripts will use the same ${remote.label} transport via the same env vars.`);
  console.log(`Attestation lives at ${cosePath}.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
