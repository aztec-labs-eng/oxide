# services

One Terraform root per environment, holding the two long-lived pieces of the resolver that need a
container image or a running instance: the ENS CCIP gateway function and the shared off-chain service
host. Applied by `oxide resolver services` after the service images are pushed.

This root exists because of *when* it runs, not *what* it manages. The bootstrap cannot own a Lambda
whose image does not exist yet, or an instance that has to be replaceable without a bootstrap apply.
A root that runs after the artifact build can own both.

## What it creates

- **The resolver gateway function** — image-based, in the resolver VPC, with the reserved concurrency
  that is the fleet's primary spend cap, plus the API Gateway invoke permission the bootstrap's HTTP
  API needs.
- **The service host** — one instance from the bootstrap's launch template, with the env's
  stable EIP associated to it. account-service is published at that address.

## What it does NOT manage

- **The gateway's substrate** — execution role, security group, log group, HTTP API, throttle, alarm.
  Those are `modules/resolver-gateway`, in the bootstrap, and they change on a different cadence.
- **What runs on the service host.** The instance is Terraform's; account-service and the resolver
  watcher are staged onto it over SSM by the deploy, and the watcher deliberately stays disabled until
  a version's resolver cutover supplies its SIPABroadcaster config.
- **Anything a cutover does.** This root is applied by `oxide resolver services` and by nothing else. A
  cutover restages the host from the instance id and image URIs that apply recorded under
  `/oxide/<env>/resolver/staged/*` — the image tag is (env, commit), so re-applying on a go-live would
  either change nothing or swap the gateway's image underneath it.
- **App contracts, ENS wiring, the resolver record.** All on-chain, all the deploy's.

## Inputs

`env_name` is the only thing this root is told about where it lives; the account and region
come from [`../envs.json`](../envs.json).

| Input | Source |
| --- | --- |
| `env_name` | the deploy's `--env` |
| `resolver_gateway_image` | `deploy/build/service-images.sh`, which builds and pushes it |
| `account_registry_address` | `oxide resolver contracts`'s `01-contracts` step, via shared SSM |
| `deposit_tokens` | derived by the deploy from the chain id and the portal token |
| `l1_rpc_url` | Secrets Manager — see below |
| `memory_size_mb`, `timeout_s`, `prover_threads` | defaults here; the gateway's own sizing, nothing else knows better |

Substrate handles come from `/oxide/<env>/resolver/*`, including the reserved concurrency —
so the bootstrap tfvar stays the single source of truth for the spend cap, and setting it no longer
needs a separate stage run to take effect.

## The one secret in state

The gateway resolves its private key, store URL and cache URL by **name** at cold start, so none of
those values enters function config or state. `l1_rpc_url` is the exception: resolver-service only
accepts it as a literal, and it embeds a provider API key, so it is written into the function
environment and therefore into this root's state (KMS-encrypted in S3, readable by anyone with state
access).

The fix is an app change — give resolver-service an `OXIDE_RESOLVER_L1_RPC_URL_SECRET_ID` matching the
three secret-id variables it already supports — after which `var.l1_rpc_url` goes away entirely.

## Plan-only CI

`infra-bootstrap.yml`'s read-only plan job does not extend to this root. Its inputs are deploy-time
artifacts (an image URI that exists only after a build) and a secret the `oxide-ci-readonly` role
cannot read. Drift here surfaces in the deploy's own plan, not in PR CI.

## State

`s3://oxide-infra-tfstate-<account-id>/oxide-resolver/<env>/services/terraform.tfstate`, locked with
S3 conditional writes (`use_lockfile`) — the scoped deploy role has no `dynamodb` in its permissions
boundary.
