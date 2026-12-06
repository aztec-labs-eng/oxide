# Operate an enclave

## Monitoring

```bash
curl -s http://<host>:8080/health          # proxy liveness
sudo journalctl -u oxide-tee-proxy -f
sudo journalctl -u oxide-tee-enclave -f
sudo nitro-cli describe-enclaves
```

`/health` only shows that the proxy is up. To check the enclave end to end, fetch its attestation, the one plaintext RPC, with `RemoteTeeSigner.getAttestation(url)` and compare its keys against the portal binding.

## Restarts change keys

Keys are generated in memory at boot and never persisted. Restarting the enclave or the instance creates a new signer, which you must [register](./register) again, within an hour of boot.

The old registration stays valid on L1 and L2. Notes it signed remain spendable, because the old public key stays in `approved_signers` forever, but nobody can produce new signatures with it.

The same commit and parameters reproduce the same PCR0, so re-registering after a restart needs no owner action, even after ownership is renounced.

## Security checklist

- **Don't put secrets on the host.** It doesn't need any: requests are sealed to the enclave and the enclave holds its own keys.
- **Serve TLS in front of the proxy.** Requests are already encrypted, but TLS also protects the plaintext attestation exchange from tampering, and clients verify attestations against L1 anyway.
- **Expect size metadata to leak.** HPKE hides content, not length. Request sizes reveal how many notes and withdrawals an operation has. These are public in the L2 transaction anyway.
- **Never run in debug mode.**
- **Keep the host patched**, but don't change the EIF. Any change to the image changes PCR0.

## Upgrades

Upgrading enclave code means a new PCR0. A portal accepts a new PCR0 only while its owner can still approve one. Once ownership is renounced, new code needs a new portal version, and users migrate by withdrawing from the old portal and depositing into the new one.
