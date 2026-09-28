# TEE registrar: package 4 implementation

**Status:** First-host worker implemented and covered by focused local tests. This is a standalone
worker process, not an AWS Lambda. It runs outside the parent host and holds the
funded L1 and L2 identities. Fleet event delivery and the identity registry are
later integrations. No live registration has been run because there is no
approved production release or deployed first host in this workspace.

## Inputs and boundary

The worker receives the reviewed manifest bytes and hash, independently reviewed
Portal code and L2 artifact hashes, a private host `/rpc` URL, an EC2 instance
ID, and a durable job directory. It has independently configured
L1/L2 endpoints and funded transaction identities. It must compare their chain
and Portal/token addresses with the reviewed manifest before sending a
transaction. It never reads transaction keys from the parent host. The output is
an admission decision for a specific `(instance ID, TEE identity, release ID)`;
it does not write a router record until the package 5 registry is defined.

The existing boot attestation and HPKE-sealed `getAttestation` RPC are sufficient
for the first host. The two possible enclave API changes and their adoption
criteria are recorded in `.context/todos.md`. Any eventual EIF change gets a
separate source review and PCR0 approval.
This boot document is an initial admission input. A long-lived registry lease
and re-admission policy must decide how to refresh trust after the certificate
or document becomes old; the first-host worker does not extend their validity.

## Shared parser change

The existing Nitro parser returned PCR0 but discarded PCR1 and PCR2. The
registrar must compare all three signed measurements with `release.json`, so
[`parsers.ts`](../yarn-project/oxide-lib/src/attestation/nitro_attestation/parsers.ts)
now reads map entries 1 and 2 and requires each to be 48 bytes, as it already
did for PCR0. The verifier still checks the COSE signature before a parsed PCR
can authorize anything.

```text
read signed Nitro PCR map
require PCR0, PCR1, and PCR2 to be 48-byte byte strings
return all three to the registrar
compare each with the reviewed release measurements
```

This shared library is included in the EIF build. Any future image containing
the change needs a new EIF measurement and release review.

## Verification before chain writes

1. Fetch the attestation through the private proxy. Treat its declared keys as
   untrusted until verification completes.
2. Verify the COSE signature and certificate chain against the AWS Nitro root
   packaged with the registrar. The root comes from the AWS Nitro Enclaves
   published root bundle, with its published SHA256 fingerprint checked when
   vendored. An absent or empty root set is an error. It must match the root
   embedded in the deployed `CertManager`.
3. Check the attestation `user_data` digest against all four public-key
   coordinates. Compare signed PCR0, PCR1, and PCR2 with the exact reviewed EIF
   measurements. Require a timestamp neither in the future beyond clock skew
   nor near Portal's one-hour registration limit. The margin must cover the
   remaining L1 staging and transaction-inclusion time; if insufficient,
   abandon this boot identity and replace the host.
4. Compute the TEE address from the attested signing key. Read Portal PCR0
   approval and any existing binding. Existing bindings must match every key and
   the approved PCR0. A failed gate cannot be rescued by a proxy `/health` reply.

The local attestation check is an early gate. The on-chain `CertManager` and
`registerTee` checks remain authoritative for L1 registration. The old upstream
registrar checked PCR0 locally and relied on those on-chain checks for the
certificate chain. This worker adds a local anchored check before paying for
staging transactions.

## Resumable sequence

The job is keyed by instance ID and attested TEE address. Save each transaction
hash for `registerTee` and `consume_signer_registration` as soon as the submit
call returns, then save their observed chain results before progressing. On
every retry, read current L1/L2 state first and resume a journaled transaction
before submitting another. The certificate and attestation staging calls are
recovered from on-chain caches rather than a per-call hash journal. Run only
one worker for an instance at a time; the file store does not provide a
distributed lock. A process killed in the narrow interval after broadcast but
before its transaction hash is saved can leave an unknown pending transaction.
The next run rechecks chain state, but if that transaction is still pending it
can submit a duplicate that later reverts. Serial execution and an operational
check for pending transactions remain first-host requirements.

```text
attest and verify reviewed release
  -> stage missing intermediate CA and leaf certificates on L1
  -> stage missing attestation hash and signature on L1
  -> submit registerTee if the exact binding is absent
  -> wait for L1 finality; recover TEEAdded message key and leaf index
  -> wait until the L1-to-L2 message is consumable
  -> submit consume_signer_registration if signer is not checkpointed on L2
  -> wait for checkpoint; read approved_signers at checkpointed state
  -> send a new HPKE-sealed getAttestation through the same private proxy
  -> decrypt and compare its TEE identity with the registered identity
  -> emit a durable admission decision for package 5
```

The sealed request is newly generated for each probe. A decrypted response
demonstrates possession of the attested P-256 private key through the current
proxy/bridge/enclave path. The response must name the same signing and encryption
keys as the chain binding. Re-fetch the plaintext attestation before the probe
and abort if the host now presents a different identity. An old admission
decision is invalid after host replacement or enclave restart.

## Failure behavior and tests

- Wrong root, signature, key digest, PCR, release tuple, or timestamp: stop before
  any chain write.
- Missing PCR0 approval or binding mismatch: stop and report the exact gate.
- Uncertain L1 or L2 transaction outcome: retain the transaction hash, query the
  chain on resume, and never infer success from submission alone.
- Proposed but uncheckpointed L2 approval: remain pending. Admission requires a
  checkpointed read of value `1`.
- Proxy failure, plaintext answer to a sealed request, wrong returned keys, or
  changed host identity: no admission.
- A successful job rerun: read back the exact L1 binding and checkpointed L2
  approval, repeat the sealed liveness probe, and return the same identity.

Use mock chain and host ports for state/failure tests, plus fixture-based Nitro
verification. A real single-host run must record staging time, L1 inclusion,
L2 checkpoint delay, attestation age at inclusion, and probe latency before
fleet automation is connected.

## Running the first host

Build `@oxide/oxide-lib` and `@oxide/tee-registrar` from `yarn-project/`.
Run the compiled `tee-registrar/dest/main.js` from a machine that can reach the
private host RPC, L1 RPC, and Aztec node. Supply the funded secrets through
`L1_PRIVATE_KEY`, `AZTEC_OPERATOR_SECRET`, and `AZTEC_OPERATOR_SALT`, plus
`L1_RPC_URL` and `AZTEC_NODE_URL` in the environment. Keep the job directory
private and durable. The worker's required arguments are:

```text
--manifest <exact reviewed release.json file>
--manifest-sha256 <reviewed SHA256 of those exact bytes>
--release-id <approved release ID>
--instance-id <EC2 instance ID>
--host-url http://<private-host>:<proxy-port>/rpc
--jobs-dir <durable private directory>
--portal-deployment-block <L1 block of Portal deployment>
--portal-code-hash <reviewed Keccak hash of deployed Portal bytecode>
--l2-artifact <compiled OxideToken JSON artifact>
--l2-artifact-sha256 <reviewed SHA256 of that exact JSON file>
```

The worker checks the manifest hash, Nitro root fingerprint, deployed Portal's
CertManager root hash, L1 bridge tuple, and L2 token class before any chain
write. Supply the Portal code hash and L2 artifact SHA256 from the separate
deployment review, not from the host being registered. Its JSON output
identifies a host that passed all current gates; it is
not yet a router registry write. The L2 token's stored Portal address is
exercised when the registration message is consumed; a separate read-only
getter is not present in the current Noir contract. The first live run must
confirm the Portal/token tuple and capture real transaction receipts and
timings before this worker is connected to fleet automation.
