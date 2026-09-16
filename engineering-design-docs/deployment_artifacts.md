# Deployment artifacts

The fleet stage stores an enclave artifact for each hash of its build inputs. It uses the first complete artifact stored for that hash. The artifact consists of the EIF bytes, their SHA-256 digest, and the PCR0 measurements. Equal inputs do not require equal results from separate builds.

The input hash includes the portal address, L2 token address, L1 chain ID, and rollup version. It also includes the Dockerfile, its local COPY inputs, the build scripts, and the toolchain pin. The build uses a copy of those files with the same bytes and executable modes. The platform is `linux/amd64`, and `SOURCE_DATE_EPOCH` is zero. Local source changes and generated contract inputs count as inputs. Build outputs that the Docker context excludes do not count.

The boot bundle and each service image have separate input hashes. A service source change outside the enclave build inputs keeps the enclave hash. Shared package manifests, the lockfile, and the artifact build scripts are enclave inputs. A change to one of those files can change the enclave hash.

## Storage and recovery

The fleet artifact bucket stores these objects:

- `artifacts/enclave/<eif-sha256>/oxide-tee.eif` and `measurements.json` contain the measured artifact.
- `artifacts/enclave-inputs/<input-hash>/artifact.json` binds the input hash to that artifact.
- `artifacts/boot/<input-hash>/boot-bundle.tar.gz` contains the host boot files.

The stage uploads the EIF and measurements before it publishes the index. The index write uses the S3 condition `If-None-Match: *`. If two builds compete, both read the first stored index. A retry after a lost write response also reads that index. Objects without an index can remain after an interrupted build. They do not identify a completed build.

On reuse, the stage downloads the EIF and checks its SHA-256 digest. It also checks that the stored measurements and index name the same PCR0. It compares the stored boot bundle with the archive made from the current inputs. A missing referenced object, invalid index, changed bytes, or access error stops the stage. It does not replace an incomplete indexed artifact with a new build.

These checks trust the measured PCR0 stored by the artifact producer. They do not measure the EIF again. The host checks the EIF digest, and enclave registration must satisfy the portal's on-chain PCR0 approval.

The stage resolves service images to ECR digests. Terraform receives digest references for the proxy, router, and registrar. The stage can accept prebuilt service images through `OXIDE_FLEET_PROXY_IMAGE`, `OXIDE_FLEET_ROUTER_IMAGE`, and `OXIDE_FLEET_REGISTRAR_IMAGE`. Each value must use `<configured-repository>@sha256:<digest>`.

`--force` still requests a fleet apply through the current step command. It does not invalidate the artifact cache. The stage selects the recorded portal and checks the RPC chain before it checks the PCR0 and applies the fleet. An equal SSM PCR0 does not bypass that chain check.

## Existing versions

Existing fleet rows and artifact keys stay valid. Their source hash is unknown. Do not create an input-hash index from a release tag or the current checkout.

For an existing version, prepare an artifact document from the live launch template and its stored measurements. Read the EIF key and digest from the launch template. Read the PCR0 from the measurements object. Use this format:

```json
{
  "schema": 1,
  "eifS3Key": "versions/v9/<old-tag>/oxide-tee.eif",
  "eifSha256": "<64 hexadecimal characters>",
  "measurementsS3Key": "versions/v9/<old-tag>/measurements.json",
  "pcr0": "<96 hexadecimal characters>"
}
```

Set `OXIDE_FLEET_ENCLAVE_ARTIFACT` to that JSON document for the fleet stage:

```sh
OXIDE_FLEET_ENCLAVE_ARTIFACT="$(cat enclave-artifact.json)" \
  deploy/deploy --deployment-env staging --version v9 --only 03-enclave-fleet --force
```

This path checks the stored artifact and requires its PCR0 to be approved on the recorded portal. Portal ownership alone does not permit explicit artifact reuse. It creates no source-hash index. The existing version reaches the same fleet apply with the same EIF and PCR0. An unadopted fleet still requires `deploy/deploy adopt-fleet` before the apply.

Keep the artifact document for later service updates to that version. To deploy changed enclave inputs, use a new version and the normal input-hash path. To return to an earlier service, supply its digest reference and the approved enclave artifact.

The router and registrar updates take effect through their Terraform services. A proxy update changes the launch template. Existing hosts keep their current proxy until replacement. After the stage, run `04-register` to replace the hosts:

```sh
deploy/deploy --deployment-env staging --version v9 --only 04-register
```

This step drains the fleet to zero before it raises the capacity. It interrupts fleet service until the new hosts register. The same replacement step applies to a proxy rollback. It keeps the approved PCR0 when the EIF stays the same.
