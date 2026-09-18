# Per-version fleet

One Terraform root per `(deployment env, version)`. `03-enclave-fleet` applies it after the artifacts are staged; a teardown destroys it. No one runs it by hand except through `deploy/deploy`.

## Resources

- Cloud Map service with registrar-pushed health.
- Launch template and Auto Scaling group for the private enclave hosts, with the launch and drain lifecycle hooks.
- Public ALB with target group, listeners, Web ACL association and, when the account publishes the HTTPS handles, the `<version>.<domain>` alias record.
- Fargate router task definition and service.
- Registrar Lambda with its EventBridge launch-hook rule.
- The registrar-errors, ALB 5xx, discovery-stale and fee-juice-low alarms.

The group starts at capacity 0. `04-register` raises the floor after the PCR0 approval and creates the tee-routable and below-floor alarms, which page on an empty fleet. Capacity is outside this state (`ignore_changes`).

## Inputs

The deploy passes the deployment env, the version, the fleet sizing from the deployment env profile, the staged artifact references and the HTTPS requirement. Shared substrate handles come from `/oxide/<env>/shared/*`. No input is secret.

Artifact identities, cache recovery, and the legacy EIF reuse path are specified in [Deployment artifacts](../../engineering-design-docs/deployment_artifacts.md).

## State

`s3://oxide-infra-tfstate-<account-id>/oxide-infra/<env>/versions/<version>/terraform.tfstate`

The lock is the S3 lockfile beside the state object. The deploy sets the working directory to `.terraform.<env>-<version>` so two versions never share a backend cache.

## Adoption of a fleet that predates this root

A version whose fleet was created by the SDK path has a `fleet` SSM record and no Terraform state. `03-enclave-fleet` and a teardown refuse such a version until it is adopted:

```
deploy/deploy adopt-fleet --deployment-env <env> --version <version> --plan-only
deploy/deploy adopt-fleet --deployment-env <env> --version <version>
```

`--plan-only` imports into a scratch state and prints the plan without a write to AWS or to the state bucket. Without it, the imports land in the version's state and the residual plan is printed. Adoption must show zero creates, zero destroys and zero replacements; the residual is the default tags.
