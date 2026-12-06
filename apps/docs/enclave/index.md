# Run an enclave

Enclaves are the second verifier in Oxide. Each one is an AWS Nitro Enclave running a pinned, reproducible image that checks operations and signs them. Anyone can run one. The more independent enclaves are online, the less users depend on any single operator staying up.

## What an enclave does

- Holds two keypairs generated at boot, which never leave it: a **secp256k1** key it signs with, and a **P-256** key clients encrypt requests to.
- Answers one plaintext request, `getAttestation`, with a Nitro attestation that binds both public keys to its image measurement (PCR0).
- Answers five encrypted signing requests: token operations, withdrawal finalisation, and the three refunds (frozen notes, frozen deposits, unprocessed deposits).
- Keeps no state, makes no outbound connections and never reads L1 or L2. Everything it needs comes in the request, with proofs.

## Architecture

<OxFlow
  :lanes="[
    { items: [
      { label: 'Client or relayer', detail: 'Seals every request to the enclave key', tone: 'actor' },
      { via: 'HTTPS POST /rpc (HPKE-sealed)', group: 'EC2 host', note: 'untrusted operator, sees ciphertext only', dashed: true, items: [
        { label: 'tee-proxy', detail: ':8080, passthrough', tone: 'neutral' },
        { via: 'TCP :5001', label: 'socat bridge', detail: 'TCP to VSOCK', tone: 'neutral' },
      ] },
      { via: 'VSOCK CID 16, port 5000', group: 'Nitro Enclave', note: 'attested by PCR0', items: [
        { label: 'socat', detail: 'VSOCK :5000 to TCP', tone: 'enclave' },
        { via: 'TCP :5001', label: 'Enclave app', detail: 'Holds keys, verifies, signs', tag: 'AWS Nitro', tone: 'enclave' },
      ] },
    ] },
  ]"
/>

The host runs three systemd units:

| Unit | Role |
| --- | --- |
| `oxide-tee-enclave` | Starts the enclave image (EIF) with `nitro-cli run-enclave`: 2 vCPU, 4 GiB, CID 16. |
| `oxide-tee-vsock-bridge` | `socat` from `127.0.0.1:5001` to VSOCK `16:5000`. |
| `oxide-tee-proxy` | Dependency-free Node HTTP server: `POST /rpc` passes framed bytes through, `GET /health` is a liveness check. |

The operator can read every byte on the host and still learns nothing about requests: they are HPKE-sealed before they reach the proxy. The operator can see request and response sizes, which reveal operation shape (counts of notes and withdrawals). Those counts are public in the resulting L2 transaction anyway.

## One image per deployment

The enclave image bakes in the deployment it serves:

- L1 portal address
- L2 token address
- L1 chain ID
- rollup version

These change PCR0, so an enclave can only ever sign for one portal, and the portal's PCR0 allow-list decides which builds may register. To serve a different deployment, build a different image.

## Running one

1. [Build the image](./build) and check your PCR0 matches the approved one.
2. [Run it](./run) on a Nitro-capable EC2 instance.
3. [Register it](./register) on the portal and on L2.
4. [Operate](./operate): monitoring, restarts and security.
