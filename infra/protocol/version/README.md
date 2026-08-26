# Protocol version

One Terraform root per `(env, version)`, applied by `oxide protocol deploy`.

## Resources

- Cloud Map service with registrar-controlled health.
- Private fleet launch template and Auto Scaling group.
- Public ALB and Fargate router.
- Registrar Lambda and EventBridge launch-hook integration.
- Router, registrar, load-balancer, fee-payer, and capacity alarms.

The group starts at zero capacity. `fleet-launch` raises its floor after PCR0 approval. Runtime
capacity remains outside Terraform through `ignore_changes`.

Before raising capacity, `fleet-launch` lowers desired capacity to zero and records the exact hosts
being retired. If one of those hosts is still held by the `oxide-registrar` launch hook, the drain
completes that action with `ABANDON` and reports its lifecycle transitions. A host whose registration
already reached `InService` follows the normal termination hook and enclave drain grace period.

`oxide protocol registrar --env <env> --version <version>` is the registrar-only recovery boundary. It
creates a fresh immutable ECR tag, applies only the Lambda resource through Terraform, verifies the
resolved Lambda digest, and preserves the recorded EIF and PCR0. Recycle a host only when the command
reports it still held in `Pending:Wait`; use the printed `fleet-launch` command so normal drain ordering
remains intact.

Version state remains under `/oxide/<env>/versions/<version>/*`. The relayer host belongs to
`infra/relayer`. The shared router log group remains environment-scoped.

## Inputs

Account and region come from [`../deploy.yaml`](../deploy.yaml). The deploy passes the environment,
version, fleet sizing, image references, EIF checksum, and boot-bundle key. Shared infrastructure is
read from `/oxide/<env>/shared/*`. No input is secret.

The protocol deploy role requires `30-access` before apply.

## State

`s3://oxide-infra-tfstate-<account-id>/oxide-infra/<env>/versions/<version>/terraform.tfstate`

State uses S3 conditional-write locking. Each version has an independent state key.

## Teardown

`oxide protocol teardown` retains the inactive version's public manifest record as deployment history,
then deregisters its Cloud Map instances, destroys this root, terminates stragglers, removes
host-derived version state, and resets the L2 accounts. It refuses the resolver's active version; cut
over first. `--complete` additionally removes the deployment tuple and ledger while retaining seed
inputs and on-chain contracts. The ASG skips drain hooks during full-version retirement.

The last active version can only be included in `oxide env destroy --version <v>`, which conditionally
withdraws it from the manifest and verifies the CloudFront view, stops the shared resolver watcher, and
clears the live marker before continuing with the environment-wide layers.

Use the deploy wrapper. A manual `terraform init` must set bucket, region, and the exact version key
together.
