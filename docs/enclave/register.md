# Register

A running enclave can sign nothing that users accept until its keys are registered on the `TeeRegistry`. Any funded L1 account can register an enclave that runs the registry's PCR0. There is no other approval.

## Before you start

- `keccak256(PCR0)` of your EIF equals the registry's `PCR0_HASH()`. See [Build and measure](./build#check-the-measurement).
- You have an L1 account with ETH for several transactions.
- The attestation is less than one hour old. The enclave makes its attestation once, at boot, and the registry rejects attestations older than `TEE_ATTESTATION_MAX_AGE` (1 hour). If you miss the window, restart the enclave. It makes new keys and a new attestation.

## Why it takes several transactions

To verify a Nitro attestation on-chain, the registry checks a P-384 certificate chain and a COSE signature over SHA-384. Together these exceed the EIP-7883 per-transaction gas limit, so the registry verifies in stages and caches each step.

## Steps

<OxSequence
  :actors="[
    { id: 'o', label: 'Registrar', tone: 'actor' },
    { id: 'e', label: 'Enclave', tag: 'AWS Nitro', tone: 'enclave' },
    { id: 'r', label: 'TeeRegistry', tag: 'Ethereum', tone: 'contract' },
    { id: 'a', label: 'L1 to L2 tree', tag: 'Aztec', tone: 'aztec' },
  ]"
  :steps="[
    { from: 'o', to: 'e', label: 'getAttestation' },
    { from: 'e', to: 'o', label: 'attestation + public keys', reply: true },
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

- the signing key is on the secp256k1 curve,
- the attestation is fresh and its PCR0 is the registry's PCR0,
- the attestation's `user_data` is the SHA-256 commitment to the signing key and the encryption key.

It then derives the enclave's L1 address from the signing key, stores the keys and sends an L1 to L2 message that announces the new signer. No contract consumes this message on L2. Each spend proves that the message is in the L1 to L2 message tree, at the leaf index that the note's `TEEMetadata` names.

The registration is complete when the message is in the L1 to L2 tree of a proven L2 block. Before then, nobody accepts a signature from that enclave. From then on, the enclave is a peer of every other registered enclave.

A registration is permanent. The registry has no way to remove an enclave.

## The registrar

`@oxide/tee-registrar` runs these steps for a fleet. It checks the host first: the certificate chain, the attested keys, and a sealed probe that only the attested encryption key can answer. It then stages and registers on L1 and resumes after a restart. Registration needs no special key. The registrar uses its own funded L1 account.

## Verify

```bash
cast call $TEE_REGISTRY 'isTeeRegistered(address)(bool)' <enclave-eth-address> --rpc-url $L1_RPC_URL
```

Clients run the same check with [`FleetSigner.connect`](/sdk/signer).
