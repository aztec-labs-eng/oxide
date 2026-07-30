---
"@oxide/scripts": patch
---

Move the 03-enclave step's host orchestration into the typed step. `deploy/enclave-stage.sh` and `enclave/aws/lib.sh` are deleted; `steps/enclave.ts` now reads top to bottom as the whole flow — resolve the portal context, get both images into ECR under one content-derived tag, launch-or-reuse the version's Nitro host, ship `host_stage.sh` over SSM, gate on the proxy's `/health`, record `pcr0` + `enclave-url`.

The step-to-script text protocol is gone with it: no `jq`-assembled stdout line, no stdout-as-return-value convention, and no re-parsing on the TS side. EC2 and SSM go through the SDK clients the workspace already depends on; ECR queries and `docker` stay CLI calls, since adding an SDK client for two lookups is the larger change. `docker login` takes its token on stdin instead of through a shell pipe.

Two reusable modules come out of it, shaped so the relayer and env-services stage scripts can follow: `lib/ec2_hosts.ts` (find-or-launch a tagged host from a launch template) and `lib/ssm_run.ts` (ship a script bundle to a host, run it, read its sentinel). The host-side half stays shell — `enclave/aws/host_stage.sh` is unchanged, and the EIF is still built on the Nitro host.

Image tags are computed identically, so images already in ECR still resolve as present and are reused rather than rebuilt.
