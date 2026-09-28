# TEE parent-host runtime

The release descriptor is `/etc/oxide/tee-release.json` with `schemaVersion: 2`. Terraform user data downloads and checks exact S3 versions of `hostRuntimeBundle` and `proxyBundle`, installs `bin/boot-tee` and the systemd units from the host tarball, stores the proxy bundle at `/var/lib/oxide/artifacts/proxy.bundle`, and starts `oxide-tee-host.service`.

The stable AMI needs Node 24 at `/usr/bin/node`, AWS CLI, Nitro CLI, Nitro allocator service, `socat`, `systemd-notify`, `tar`, and the usual systemd tools. The parent role needs read access to the pinned manifest version and EIF key. It does not need registration keys or identity-registry write access.

## Build and publish bundles

Run from the repository root after reviewing the source and committing the intended version:

```sh
YARN_ENABLE_IMMUTABLE_INSTALLS=1 YARN_ENABLE_SCRIPTS=false corepack yarn workspaces focus @oxide/deploy-tools
corepack yarn deploy:build
corepack yarn deploy build_tee_proxy_bundle dist/tee-host/proxy.bundle
corepack yarn deploy build_tee_host_bundle dist/tee-host/host-runtime.tar.gz
corepack yarn deploy publish_tee_host_bundles "$ARTIFACT_BUCKET" dist/tee-host/host-runtime.tar.gz dist/tee-host/proxy.bundle
```

The last command requires a versioned S3 bucket and prints the exact `bucket`, `key`, `versionId`, and `sha256` fields for Terraform. It is a separate publish action; building bundles locally does not upload them. The proxy bundle contains only `package.json`, `dest/framing.js`, and `dest/proxy.js`. The host bundle has one executable and four systemd units. Neither includes release secrets.

## Boot sequence and failure behavior

`boot-tee prepare` checks the descriptor, downloads the manifest and EIF, verifies their local SHA256 values, compares the manifest source commit, bridge context, EIF key and hash, and PCR0/1/2, then checks `nitro-cli describe-eif`. It also checks the staged proxy bundle and extracts its three known files. Only after these checks does it install the EIF and proxy, configure the Nitro allocator, and write `/run/oxide/verified.json`.

The host unit then starts the enclave supervisor, bridge, and proxy in order. The supervisor runs `nitro-cli run-enclave` without debug mode, records its actual CID and a new generation ID, and checks that the same enclave remains running. The bridge uses that CID. A failed enclave unit stops the bridge; a failed bridge stops the proxy. None of these services restarts in place, because a new enclave would have new keys. The registrar must use a fresh attestation and sealed challenge through `/rpc` before registering or admitting this identity. Proxy `/health` is process liveness only.

The host does not modify the identity registry. The registrar and router need bounded probes or leases to remove an unexpectedly failed host from routing. The host's `boot-tee status` command reports the live enclave ID, CID, generation, and release ID for local operations; it is not an admission proof.

After installing these units, Terraform user data must enable `oxide-tee-host.service` as well as start it. Every start reruns the manifest, EIF, and proxy checks before launching a new enclave. The installed host bundle was checked by Terraform user data at first boot; the current user-data script does not retain its raw tarball for a second check after reboot.

The first real host still needs a reviewed EIF, an artifact bucket, a stable AMI, and the registrar's admission path. The local tests use fake AWS/Nitro commands; they do not prove a real Nitro launch or L1/L2 registration.

## Local checks

```sh
node --test tee-host/test_boot_tee.mjs
node --check tee-host/bin/boot-tee
```
