# Run an enclave

Enclaves are Oxide's second verifier. Each one is an AWS Nitro Enclave that runs a pinned, reproducible image. It checks operations and signs them. Any funded Ethereum account can register an enclave that runs the PCR0 of a `TeeRegistry`.

## What an enclave does

- At boot it makes two keypairs that never leave it: a secp256k1 key that it signs with, and a P-256 key that clients seal requests to.
- It answers one plaintext request, `getAttestation`. The reply is a Nitro attestation that binds both public keys to the image measurement (PCR0).
- It answers five sealed requests: token operations, withdrawal finalization, and the three refunds (frozen notes, frozen deposits, unprocessed deposit).
- It keeps no state and makes no outbound connections. It does not read L1 or L2. Each request brings the data it needs, with proofs.

The image does not know which portal it serves. Each sealed request names its portal link (portal, L2 token and `TeeRegistry`), and each signature commits to it. One image, and so one PCR0, serves every portal of a bridge factory.

Each instance signs at most 1,000,000 signatures, less a random amount of up to 10%, so that instances that boot together do not stop together. At the limit the process exits and its keys are lost. A replacement boots with new keys and registers again.

## Architecture

<OxFlow
  :lanes="[
    { items: [
      { label: 'Client or relayer', detail: 'Seals each request to one enclave', tone: 'actor' },
      { via: 'HTTPS POST /rpc', label: 'tee-router', detail: 'Picks the enclave, never decrypts', tone: 'neutral' },
      { via: 'POST /rpc (HPKE-sealed)', group: 'EC2 host', note: 'untrusted operator, sees ciphertext only', dashed: true, items: [
        { label: 'tee-proxy', detail: 'Passthrough', tone: 'neutral' },
        { via: 'TCP :5001', label: 'VSOCK bridge', detail: 'socat, TCP to VSOCK', tone: 'neutral' },
      ] },
      { via: 'VSOCK port 5000', group: 'Nitro Enclave', note: 'attested by PCR0', items: [
        { label: 'Enclave app', detail: 'Holds keys, verifies, signs', tag: 'AWS Nitro', tone: 'enclave' },
      ] },
    ] },
  ]"
/>

| Part | Role |
| --- | --- |
| `tee-router` | The fleet's HTTP front. It sends a request that names an enclave to that enclave, and other requests to the next ready enclave. It also limits the bytes that each client IP can send. |
| `tee-proxy` | A Node HTTP server on each host. `POST /rpc` passes the framed bytes through. `GET /health` checks only that the proxy is up. |
| VSOCK bridge | `socat` from `127.0.0.1:5001` to the enclave's VSOCK port 5000 |
| `tee-registrar` | Checks each new host and registers its enclave on the `TeeRegistry` |

The operator can read every byte on the host and still learns nothing about request content, because the client seals each request before it leaves. The operator sees request and response sizes. These show the number of notes and withdrawals in an operation, and which block created each spent note.

## Steps

1. [Build and measure the image](./build), and check that its PCR0 is the one that the `TeeRegistry` accepts.
2. [Run it](./run) on a Nitro-capable EC2 host.
3. [Register it](./register) on the `TeeRegistry`.
4. [Operate it](./operate).
