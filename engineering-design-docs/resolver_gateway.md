# Resolver gateway deployment

Run one gateway deployment at a time. The deployment script does not serialize concurrent runs.

## Versioned routing

The resolver gateway runs as a Lambda function. Each deployment publishes an immutable version and moves the `live` alias to that version. API Gateway uses the alias after the routing migration.

Terraform owns the API integration and deployment configuration. The deployment script owns the Lambda function, published versions, alias, and invoke permissions.

The script reuses a published version when its managed configuration matches the latest function configuration. An alias revision check protects cutover against concurrent changes. After cutover, the script checks the gateway health endpoint. If that check fails, the script restores the previous alias version when one exists.

## Routing migration

1. Keep `resolver_gateway_use_alias` false during the initial infrastructure apply.
2. Run the gateway stage with `BOOTSTRAP_ALIAS=true` to publish the serving configuration and prepare `live`.
3. Set `resolver_gateway_use_alias` true and apply the infrastructure.
4. Run the gateway stage normally to deploy the new image and remove the legacy invoke permission.

The initial deployment keeps the unqualified permission while the integration still uses it. Terraform requires the alias to exist before the integration targets it.

Health readiness at this layer covers application startup. It does not require prover initialization or a synthetic proof.

Complete the migration steps together. Normal deployment stops until the integration targets `live`. Existing-function bootstrap changes neither serving code nor configuration. Fresh-function bootstrap creates the function, applies its reservation, grants both invoke permissions, and checks health. Bootstrap preserves an existing alias target.

Smoke-failure rollback uses the revision returned by cutover, so it cannot overwrite a later operator change. Cutover atomically records the previous and candidate versions in the alias description. Health success or successful rollback clears that record. An interrupted run can leave the candidate serving traffic. A rerun refuses changes while that record remains.

For recovery, inspect `aws lambda get-alias --function-name <function> --name live`. After checking health and pool readiness, restore the recorded previous version:

```sh
aws lambda update-alias --function-name <function> --name live --function-version <previous> --description '' --revision-id <inspected-revision>
```

Alternatively, accept the current candidate after checking health with the same command without `--function-version <previous>`. Both commands reject intervening alias changes.

## Provisioned capacity

The provisioned count defaults to 14. Basic provisioning allows cold starts after alias cutover. The later deployment-availability layer changes that sequence as described below.

Bootstrap allocates no pool. Normal staging requires alias routing. If the account quota prevents reservation, the stage warns and skips allocation. Native initialization and proof warm-up remain separate startup features.

## Native prover selection

The resolver proof library requires the native bb backend. The resolver image selects the binary from its matching bb.js dependency and checks that it is executable. Both resolver image build paths target linux/amd64.

A native initialization failure rejects the proof request instead of selecting WASM. This layer does not initialize the prover during gateway startup. Enclave hashing keeps its separate WASM configuration.

## Deployment-time warm capacity

The stage provisions the candidate version before moving `live`. It waits for `READY`, switches traffic, and retains the previous pool through the health check. A failed allocation leaves traffic on the previous version. A failed health check can restore that version with its warm pool intact.

Reserved concurrency defaults to 80 to accommodate deployment overlap. Terraform checks both the two-pool requirement and admitted traffic plus the idle candidate pool. Operators must size these values for their workload.

Successful cleanup removes only the recorded previous pool. Cleanup failure stops staging and retains pending metadata for manual recovery. Failed candidate cleanup never removes the serving pool. Interrupted deployments can leave allocations for manual cleanup. For manual rollback after cleanup, provision the previous version before moving the alias.

Bootstrap and the initial routing migration still use on-demand invocation until the first normal capacity deployment. This layer protects routine version replacement, not spillover beyond the provisioned count.

## Proof warm-up

The gateway initializes the native prover before it opens its listener. During provisioned-concurrency initialization, it also generates one resolver proof from fixed synthetic inputs. It discards the result. On-demand initialization skips the synthetic proof.

A 20-second timeout covers both operations. A failure prevents gateway readiness and can cause the candidate allocation to fail. The deployment stage then preserves the serving version.

The synthetic proof exercises deferred proving work before the first request. Benchmark its latency benefit and startup cost before enabling this layer in production. This change does not establish a measured performance benefit.

## Rate-limiter warm-up

During provisioned-concurrency initialization, the gateway waits for the rate-limiter connection before it opens its listener. On-demand initialization skips this wait.

The wait uses the rate limiter's usual one-second command bound. A failure writes a warning, and startup continues. The rate limiter still waits for the connection on each request, so a failed warm-up changes latency only. It never changes an allow or deny decision.

This layer does not establish a measured latency benefit. Measure the first-request delay through an initialization, idle, and resume cycle before you rely on it.
