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

## Capacity

The environment profile sets the gateway capacity in its `resolverGateway` field. Every environment that runs a resolver operator sets the field. `reservedConcurrency` has no default, so the profile must set it. Another field that the profile does not set keeps the default of the resolver Terraform roots. Production environments must set all fields.

- `reservedConcurrency` is the maximum number of resolves that run at the same time. It is also the spend cap. A request above it gets a Lambda throttle error, which the client sees as an HTTP 503.
- `provisionedConcurrency` is the number of initialized executions that the `live` alias keeps. These executions do not have a cold start. Calculate it as the API rate multiplied by the warm resolve time, plus 2.
- `apiRateLimit` and `apiBurstLimit` are the API stage throttle. A request above the throttle gets an HTTP 429 at the API, before it starts an execution.

The API must not admit more resolves than the gateway can run. The deployer refuses a profile where the API rate multiplied by the worst-case resolve time (10 seconds), plus the burst, is more than the reserved concurrency. Then the throttle, not the Lambda, rejects excess load.

The foundation stage applies the throttle. The runtime stage applies the concurrency. When the alias moves to a new version, Lambda allocates the provisioned executions again, and requests can get cold starts during the allocation.

## Native prover selection

The resolver proof library requires the native bb backend. The resolver image selects the binary from its matching bb.js dependency and checks that it is executable. Both resolver image build paths target linux/amd64.

A native initialization failure rejects the proof request instead of selecting WASM. This layer does not initialize the prover during gateway startup. Enclave hashing keeps its separate WASM configuration.
