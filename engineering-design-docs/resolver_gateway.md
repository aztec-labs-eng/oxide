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

The `resolver` block of the environment profile sets the gateway reserved concurrency and the provisioned concurrency of the `live` alias. The resolver runtime apply sets both, so a value changed by hand goes back to the profile value at the next apply.

When all reserved executions are busy, Lambda refuses the next request and the API returns 503. The provisioned executions stay warm, so a resolve that one of them serves does not wait for a cold start. A provisioned concurrency of 0 keeps no execution warm.

The `resolver` block also sets the API stage throttle. A resolve takes up to 8 s, so the stage can admit the rate limit × 8 + the burst limit resolves at the same time. The runtime plan fails when the reserved concurrency is below that number, or when the foundation state does not give the throttle.

Provisioned concurrency counts against the reserved concurrency. The reserved concurrency counts against the Lambda account limit, and AWS keeps at least 100 executions of that limit unreserved.

## Native prover selection

The resolver proof library requires the native bb backend. The resolver image selects the binary from its matching bb.js dependency and checks that it is executable. Both resolver image build paths target linux/amd64.

A native initialization failure rejects the proof request instead of selecting WASM. This layer does not initialize the prover during gateway startup. Enclave hashing keeps its separate WASM configuration.
