# TEE parent-host runtime

Terraform user data writes a small descriptor at `/etc/oxide/tee-release.json`
with the catalog bucket, host release `{path,sha256}`, release ID, and host
sizing. It downloads the host record and hashes it before reading its runtime
and proxy references. Both bundles are hashed before their code is installed
or run. The verified record is stored at `/etc/oxide/host-release.json`.

The stable AMI needs Node 24, AWS CLI, Nitro CLI, the Nitro allocator service,
`socat`, `systemd-notify`, `tar`, and systemd. The parent role can read only
the selected host record and its three artifacts; it has no registration keys
or identity-registry write access.

`boot-tee prepare` rechecks the host record hash and identity, downloads and
hashes the EIF, compares PCR0/1/2 with `nitro-cli describe-eif`, checks the
proxy bundle, then writes `/run/oxide/verified.json`. The supervisor starts
the enclave without debug mode and uses its actual CID and a new boot
generation. The registrar performs attestation, registration, and a fresh
sealed probe before admitting a READY identity. Proxy `/health` alone is only
process liveness.

```sh
node --test tee-host/test_boot_tee.mjs
node --check tee-host/bin/boot-tee
```
