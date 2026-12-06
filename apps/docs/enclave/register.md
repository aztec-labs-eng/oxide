# Register on the portal

A running enclave can't sign anything users will accept until its keys are registered on L1 and mirrored to L2. Registration is permissionless once the enclave's PCR0 is on the portal's allow-list.

## Before you start

- The portal is initialised (bound to its L2 token).
- `keccak256(PCR0)` is approved on the portal: `$approvedTeePcr0` returns `true`.
- You have an L1 account with ETH for about five transactions, and an Aztec account with fee juice for one.
- **The attestation is less than an hour old.** The enclave produces its attestation once, at boot, and the portal rejects attestations older than one hour. If you miss the window, restart the enclave. It generates new keys and a new attestation.

## Why it takes several transactions

Verifying a Nitro attestation on-chain means checking a P-384 certificate chain and a COSE signature over SHA-384. Together that exceeds the EIP-7883 per-transaction gas limit, so verification is staged and each step is cached on-chain.

## Steps

<OxSequence
  :actors="[
    { id: 'o', label: 'Operator', tone: 'actor' },
    { id: 'e', label: 'Enclave', tag: 'AWS Nitro', tone: 'enclave' },
    { id: 'p', label: 'OxidePortal', tag: 'Ethereum', tone: 'contract' },
    { id: 't', label: 'OxideToken', tag: 'Aztec', tone: 'aztec' },
  ]"
  :steps="[
    { from: 'o', to: 'e', label: 'getAttestation' },
    { from: 'e', to: 'o', label: 'attestation + public keys', reply: true },
    { from: 'o', to: 'p', label: 'verifyTeeCACert (each CA)' },
    { from: 'o', to: 'p', label: 'verifyTeeClientCert' },
    { from: 'o', to: 'p', label: 'verifyTeeAttestationHash' },
    { from: 'o', to: 'p', label: 'verifyTeeAttestationSig' },
    { from: 'o', to: 'p', label: 'registerTee(attestation, keys)' },
    { from: 'p', to: 't', label: 'L1 to L2: new signer' },
    { note: 'Wait for the message to reach L2' },
    { from: 'o', to: 't', label: 'consume_signer_registration' },
  ]"
/>

`registerTee` re-parses the attestation and checks:

- PCR0 is approved and the attestation is fresh.
- The attestation's `user_data` equals SHA-256 of the supplied signing and encryption public keys.
- The signing key is on the secp256k1 curve.

It then derives the enclave's L1 address from the signing key, stores the binding and emits the L1 to L2 message. Anyone can call `consume_signer_registration` on L2 to add the key to `approved_signers`. From then on the enclave is a peer of every other registered enclave.

## Using the script

[`yarn-project/scripts/src/deploy/register_enclave.ts`](https://github.com/aztec-labs-eng/oxide/blob/main/yarn-project/scripts/src/deploy/register_enclave.ts) runs the whole sequence, is safe to re-run, and resumes from wherever it stopped. It reads the deployment from environment variables (`PORTAL_ADDRESS`, `L2_TOKEN_ADDRESS`, `ETHEREUM_HOST`, `AZTEC_NODE_URL`, `L1_PRIVATE_KEY`, `TEE_ENCLAVE_HTTP_URL`):

```bash
cd yarn-project
yarn workspace @oxide/scripts deploy:register-enclave --env local
```

`--env local` (the default) reads its configuration from `yarn-project/scripts/.env` and pays L2 fees through a sponsored fee payment contract, which only exists on test networks. `--env dev|staging|prod` reads configuration from Aztec Labs' AWS account and needs `--version`. Outside those environments on mainnet, use the script as the reference for the call sequence and pay the single L2 call with your own fee juice.

If the PCR0 isn't approved yet and the key is the portal owner, the script approves it first. On the Aztec Labs environments (`--env dev|staging|prod`) it also renounces portal ownership at the end.

## Verify

```bash
cast call $PORTAL_ADDRESS 'isTeeActive(address)(bool)' <enclave-eth-address> --rpc-url $L1_RPC_URL
```

Clients run the same checks automatically with [`RemoteTeeSigner.connect`](/sdk/signer).
