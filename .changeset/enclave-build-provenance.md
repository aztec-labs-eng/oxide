---
"@oxide/scripts": patch
---

Record and publish what determined a version's PCR0. The portal's approved-PCR0 set is frozen once `04-register` renounces ownership, so re-registering an enclave for a live version means reproducing an exact set of build inputs — which nothing recorded.

`enclave/build.sh` writes `build-provenance.json` (source hash, `SOURCE_DATE_EPOCH`, local image id). `steps/enclave.ts` completes it with the baked L1 chain id and both ECR manifest digests, joins it with the `nitroCliVersion` the host now reports — nitro-cli's bundled kernel/init blobs are the other half of PCR0 — and stores the result in version SSM. `05-registry` publishes it as `provenance.enclaveBuild` in the env registry, alongside `provenance.toolchain` (the `aztec` / `forge` / `nargo` / `bb` / `node` versions on the machine that built the contracts and circuits).

The record is complete-or-absent: on a restage that reuses images, the stored image half is carried forward with the freshly-observed nitro-cli version rather than half-populated. `build-provenance` is an L1/L2 output rather than a host-derived one, so a standard teardown and restage cannot lose it — only `--complete`, which changes the portal and invalidates it anyway. Both `provenance` and its members are optional in the schema, so versions published before this stay valid.

`nitroCliVersion` is pinned in the schema to an RPM version-release, which is the format `tee-host-template`'s `nitro_cli_version` accepts — so the recorded value is directly usable as the pin.
