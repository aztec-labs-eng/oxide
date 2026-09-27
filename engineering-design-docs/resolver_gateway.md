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

The stage moves the alias and checks health. After health passes, it releases the previous version’s pool and provisions the serving version. It waits for `READY` before reporting success. Requests can encounter cold starts during allocation. `deployments/<env>.json` sets the counts: `gatewayConcurrency` is the reserved concurrency of the function, and `gatewayProvisionedConcurrency` is the provisioned count of the `live` alias.

The API throttle must fit the reserved concurrency: the throttle rate × the 8 s worst-case resolve + the burst must not be more than `gatewayConcurrency`. If it is more, the overflow gets Lambda throttle errors instead of a 429 at the edge. The deploy reads the throttle from the gateway handles and stops before the plan when the throttle does not fit.

Bootstrap does not allocate capacity. Normal staging requires alias routing. If the account quota prevents reservation, the stage warns and skips allocation.

An allocation failure stops the stage. Inspect the live alias and follow the recovery procedure before retrying a pending cutover. A failed health check restores the previous version before pool replacement. An interrupted deployment can leave allocations for manual cleanup.

This layer provisions application environments. Native prover initialization and synthetic proof warm-up are separate changes. Keeping both versions warm during deployment is a later change.

## Native prover selection

The resolver proof library requires the native bb backend. The resolver image selects the binary from its matching bb.js dependency and checks that it is executable. Both resolver image build paths target linux/amd64.

A native initialization failure rejects the proof request instead of selecting WASM. This layer does not initialize the prover during gateway startup. Enclave hashing keeps its separate WASM configuration.
