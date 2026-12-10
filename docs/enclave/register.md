# Register

A running enclave can sign nothing that users accept until its keys are registered on the `TeeRegistry`. Any funded L1 account can register an enclave that runs the registry's PCR0. There is no other approval.

## Before you start

- `keccak256(PCR0)` of your EIF equals the registry's `PCR0_HASH()`. See [Build the image](./build#check-the-measurement).
- You have an L1 account with ETH for several transactions.
- The attestation is less than one hour old. The enclave makes its attestation once, at boot, and the registry rejects attestations older than `TEE_ATTESTATION_MAX_AGE` (1 hour). If you miss the window, restart the enclave. It makes new keys and a new attestation.

## Why it takes several transactions

To verify a Nitro attestation on-chain, the registry checks a P-384 certificate chain and a COSE signature over SHA-384. Together these exceed the EIP-7883 per-transaction gas limit, so the registry verifies in stages and caches each step.

## Steps

<OxSequence
  :actors="[
    { id: 'o', label: 'You', tone: 'actor' },
    { id: 'e', label: 'Enclave', tag: 'AWS Nitro', tone: 'enclave' },
    { id: 'r', label: 'TeeRegistry', tag: 'Ethereum', tone: 'contract' },
    { id: 'a', label: 'L1 to L2 tree', tag: 'Aztec', tone: 'aztec' },
  ]"
  :steps="[
    { from: 'o', to: 'e', label: 'getAttestation' },
    { from: 'e', to: 'o', label: 'attestation', reply: true },
    { from: 'o', to: 'r', label: 'verifyTeeCACert (each CA)' },
    { from: 'o', to: 'r', label: 'verifyTeeClientCert' },
    { from: 'o', to: 'r', label: 'verifyTeeAttestationHash' },
    { from: 'o', to: 'r', label: 'verifyTeeAttestationSig' },
    { from: 'o', to: 'r', label: 'registerTee(attestation, keys)' },
    { from: 'r', to: 'a', label: 'registration message' },
    { note: 'Done when a proven L2 block contains the message' },
  ]"
/>

`registerTee` parses the attestation again and checks that:

- the signing key is an LMS public key of the supported parameter set (`LMS_SHA256_M24_H20` with `LMOTS_SHA256_N24_W4`),
- the attestation is fresh and its PCR0 is the registry's PCR0,
- the attestation's `user_data` is the SHA-256 commitment to the signing key and the SHA-256 hash of the encryption key.

It then registers the signing key and the encryption key's hash under the enclave's TEE id, the keccak-256 hash of the signing key, and sends an L1 to L2 message that announces the new signer. No contract consumes this message on L2. Each spend proves that the message is in the L1 to L2 message tree, at the leaf index that the note's `TEEMetadata` names.

The registration is complete when the message is in the L1 to L2 tree of a proven L2 block. Before then, nobody accepts a signature from that enclave. From then on, the enclave is a peer of every other registered enclave.

A registration is permanent. The registry has no way to remove an enclave.

## Register with TypeScript

`@oxide/l1-contracts` has a `TeeRegistryContract` with one method for each call, and `@oxide/oxide-lib` parses the attestation. Fetch the attestation from your proxy as a client does (the `getAttestation` RPC), then:

```ts
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';
import { decodeAttestationTbs } from '@oxide/oxide-lib/attestation/attestation_tbs.js';
import { TeeRegistryContract } from '@oxide/l1-contracts/tee_registry.js';

const registry = new TeeRegistryContract(walletClient, TEE_REGISTRY);
const opts = { waitForReceipt: true };

const { ca, client, leafCertHash } = getCertStagingEntries(attestation.attestation);
for (const entry of ca) {
  if (!(await registry.isTeeCertStaged(entry.certHash))) {
    await registry.verifyTeeCACert(entry.cert, entry.parentCertHash, opts);
  }
}
await registry.verifyTeeClientCert(client.cert, client.parentCertHash, opts);

const { attestationTbs, attestationTbsKeccak, signature } = decodeAttestationTbs(attestation.attestation);
await registry.verifyTeeAttestationHash(attestationTbs, opts);
await registry.verifyTeeAttestationSig(attestationTbsKeccak, signature, leafCertHash, opts);

const { publicKey, encryptionPublicKey } = attestation.userData;
await registry.registerTee(attestationTbs, signature, publicKey, encryptionPublicKey.hash(), opts);
```

Any funded L1 account can send these transactions. Keep its key off the enclave host. The intermediate certificates are shared by many enclaves, so another operator may already have staged them.

## Verify

```bash
cast call $TEE_REGISTRY 'isTeeRegistered(bytes32)(bool)' <tee-id> --rpc-url $L1_RPC_URL
```

Clients run the same check with [`FleetSigner.connect`](/sdk/signer).
