# Operate an enclave

## Monitoring

```bash
curl -s http://<host>:<proxy-port>/health    # proxy liveness
sudo journalctl -u oxide-tee-enclave -f
sudo journalctl -u oxide-tee-proxy -f
sudo nitro-cli describe-enclaves
```

`/health` shows only that the proxy is up. To check the enclave end to end, fetch its attestation, the one plaintext RPC, and compare its keys with the registration on the `TeeRegistry`. `FleetSigner.connect` does this.

## Keys live as long as the enclave

The enclave makes its keys in memory at boot and never stores them. A restart of the enclave or of the host makes a new signer. Register it again within an hour of boot.

The old registration stays valid. Notes that the old key signed can still be spent, because the old registration message stays in the L1 to L2 tree. Nobody can make new signatures with the old key.

An enclave also stops when it reaches its signature limit. Then start it again and register the new keys. Run more than one enclave so that clients can use another one in the meantime.

## Security checklist

- Keep secrets off the host. It needs none for the enclave: clients seal requests to the enclave, and the enclave holds its own keys. The L1 key that registers the enclave does not need to be on the host.
- Serve TLS in front of the proxy. Requests are already sealed, but TLS protects the plaintext attestation fetch from tampering. Clients also check the attestation against L1.
- Request sizes are not hidden. HPKE hides the content of a request. It does not hide its length.
- Do not run the enclave in debug mode. A debug enclave reports an all-zero PCR0, which no `TeeRegistry` accepts.
- Patch the host, but do not change the EIF. Any change to the image changes PCR0.

## Upgrades

New enclave code means a new PCR0. A `TeeRegistry` accepts one PCR0 for life, so new code needs a new bridge factory and new portals. Users then move by a withdrawal from the old portal and a deposit into the new one. Withdrawals and refunds from the old portals still need a running enclave of the old image.
