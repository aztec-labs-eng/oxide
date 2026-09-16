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

Service images resolve to ECR digests before Terraform planning. Declare each image as `source` or `pinned` in the desired-state file. A pinned image uses `<configured-repository>@sha256:<digest>`. Environment overrides and numbered deployment steps are not accepted by the desired-state CLI.

## Prepare artifacts

Save and inspect an artifact plan before building or publishing cache entries:

```sh
deploy/deploy plan --env staging --file deployments/staging.json --profile oxide-staging --target artifacts --out .deploy-plans/artifacts.json
deploy/deploy apply --env staging --file deployments/staging.json --profile oxide-staging --plan .deploy-plans/artifacts.json
```

A desired file that selects zk.money also needs `--frontend-checkout` and `--frontend-profile` on both commands. Use the reviewed frontend revision. See [the saved-plan command flow](deployment_plans.md).

After artifact preparation, save a new deployment plan. Inspect its resolved image digests, EIF digest and PCR0. Artifact preparation does not approve a PCR0 or change a running fleet.

## Existing versions

Existing fleet rows and artifact keys stay valid. Their source hash is unknown. Do not create an input-hash index from a release tag or the current checkout. Keep an existing version as an external snapshot until its ownership and artifact inputs have been reviewed.

The low-level fleet stage retains its legacy explicit-artifact support for adoption and rehearsal. The desired-state CLI does not expose that path. Do not use the removed numbered-step or `--force` commands to update a live fleet.

Router and registrar updates take effect through their Terraform services. A proxy update changes the launch template. Existing hosts keep their current proxy until replacement. Inspect the saved capacity and drain actions before applying a proxy change or rollback.
