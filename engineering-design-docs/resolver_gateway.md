# Resolver gateway deployment

Run one gateway deployment at a time. The deployment script does not serialize concurrent runs.

## Versioned routing

The resolver gateway runs as a Lambda function. Each deployment publishes an immutable version and moves the `live` alias to that version. API Gateway always targets the alias.

Terraform owns the API integration and deployment configuration. The deployment script owns the Lambda function, published versions, alias, and invoke permissions.

The script reuses a published version when its managed configuration matches the latest function configuration. An alias revision check protects cutover against concurrent changes. After cutover, the script checks the gateway health endpoint. If that check fails, the script restores the previous alias version when one exists.

## Deployment

1. Apply Terraform to provision the API with the known `live` alias address.
2. Run the gateway stage to create or update the function code and configuration.
3. The stage publishes a version, creates or updates `live`, grants invocation permission, and checks health.

Terraform does not require the function or alias to exist. Requests fail until initial deployment creates both and grants permission. Migrating an existing unqualified integration can also interrupt requests between the Terraform apply and staging.

Traffic moves when the alias changes. Health readiness covers application startup, without prover initialization or a synthetic proof.

Smoke-failure rollback uses the revision returned by cutover, so it cannot overwrite a later operator change. Cutover atomically records the previous and candidate versions in the alias description. Health success or successful rollback clears that record. An interrupted run can leave the candidate serving traffic. A rerun refuses changes while that record remains.

For recovery, inspect `aws lambda get-alias --function-name <function> --name live`. After checking health and pool readiness, restore the recorded previous version:

```sh
aws lambda update-alias --function-name <function> --name live --function-version <previous> --description '' --revision-id <inspected-revision>
```

Alternatively, accept the current candidate after checking health with the same command without `--function-version <previous>`. Both commands reject intervening alias changes.

## Provisioned capacity

The stage moves the alias and checks health. After health passes, it releases the previous version’s pool and provisions the serving version. It waits for `READY` before reporting success. Requests can encounter cold starts during allocation. The default provisioned count is 14 and reserved concurrency remains 70.

Bootstrap does not allocate capacity. Normal staging requires alias routing. If the account quota prevents reservation, the stage warns and skips allocation.

An allocation failure stops the stage. Inspect the live alias and follow the recovery procedure before retrying a pending cutover. A failed health check restores the previous version before pool replacement. An interrupted deployment can leave allocations for manual cleanup.

This layer provisions application environments. Native prover initialization and synthetic proof warm-up are separate changes. Keeping both versions warm during deployment is a later change.

## Native prover selection

The resolver proof library requires the native bb backend. The resolver image selects the binary from its matching bb.js dependency and checks that it is executable. Both resolver image build paths target linux/amd64.

A native initialization failure rejects the proof request instead of selecting WASM. This layer does not initialize the prover during gateway startup. Enclave hashing keeps its separate WASM configuration.

## Gateway host

An account's Lambda memory quota limits how fast one resolve can prove. A new account gets 3,008 MB, which is about 1.7 vCPUs. A gateway host removes that limit. It is an EC2 instance that runs the same resolver image in gateway mode, and it can have more vCPUs.

CloudFront sends each resolve to the host first. On a 500, 502, 503, or 504 response, or a failed connection, CloudFront sends the same request to the Lambda API. A 4xx response, which includes a 429 from the rate limiter, is an answer, so it does not fail over. The host and the Lambda share the store and the rate limiter, so both give the same answers.

An origin group allows only GET, HEAD, and OPTIONS. EIP-3668 clients use GET when the gateway URL contains `{data}`, and the on-chain URL does. A client that sends POST gets no gateway while the host is on.

The host launches from the service host's launch template, with a larger instance type. That template already has the gateway's secrets, ECR, and SSM access, and it admits CloudFront to the resolver port. The host has a stable EIP, and CloudFront reaches it at the EIP's public DNS name.

Any Lambda invocation means that the host failed a request. The `gateway-host-failover` alarm fires on one invocation.

Turn on a host in this order:

1. Add the generation to the bootstrap `gateway_hosts` with the value `false`, then apply the bootstrap. This allocates the EIP and admits the host to the cache.
2. Set `services.gatewayHost` in the deployment spec, then run the deploy. The deploy launches the host and starts the gateway container.
3. Make sure that the host answers `/health`. Then set the `gateway_hosts` value to `true` and apply the bootstrap. CloudFront then sends resolves to the host.

To turn the host off, do these steps in reverse order.
