# Resolver gateway deployment

The resolver runs as one process on the service host of its runtime generation. The process serves the ENS CCIP gateway and the SIPA deposit watcher (`OXIDE_RESOLVER_MODE=all`). A CloudFront distribution per generation terminates TLS in front of the host. No Lambda function and no API Gateway take part.

## Topology

Each runtime generation owns these resources:

- An Elastic IP and one service host, launched from the shared launch template.
- A CloudFront distribution with a WAF web ACL for the geo rules, a CORS response policy, and an origin request policy that forwards `CloudFront-Viewer-Address`.
- A CloudWatch log group `/oxide/<env>-<generation>/resolver-service` and the resolver alarm set.

The origin of the distribution is the public DNS name of the Elastic IP. In `us-east-1` the name is `ec2-<a>-<b>-<c>-<d>.compute-1.amazonaws.com`. Terraform derives the name from the address at allocation time, so the origin exists before the host does. CloudFront connects over plain HTTP to port 8081. The host security group admits that port only from the CloudFront origin-facing prefix list.

The bootstrap publishes two handles per generation under `/oxide/<env>/generations/<generation>/resolver-gateway/`:

- `public-url`, the CloudFront URL that the on-chain resolver record points at.
- `log-group`, the log group the host ships the container logs to.

The shared host publishes the same two handles under `/oxide/<env>/shared/resolver-gateway/`.

## Deployment

The canonical pipeline deploys the resolver with three resources:

1. `environment/infrastructure` creates the host from the launch template and associates the Elastic IP. The Terraform root in `infra/environment` owns only these two resources.
2. `labels/<label>/services/resolver` stages the `oxide-resolver-service` unit over SSM on the host, for the active label only. The unit runs the resolver image in mode `all` with `OXIDE_RESOLVER_PROXY_KIND=cloudfront`, the shared SQL store, the Redis rate limiter, and the broadcaster configuration of the label.
3. The cutover writes the resolver record with the CloudFront URL of the generation.

The manifest field `resolverGatewayUrl` must equal the `public-url` handle of the generation. The pipeline refuses to plan the environment when the two differ.

The host staging script removes an `oxide-resolver-watcher` unit that an earlier deployment left on the host. Two watcher loops against one store broadcast the same funded SIPA twice.

The legacy scripts in `deploy/` stage the same unit on the shared host.

## Client address and rate limit

The gateway reads the client address from `CloudFront-Viewer-Address`. CloudFront sets this header itself and removes a copy that the client sends. `X-Forwarded-For` stays under client control, so the gateway ignores it. The rate limiter keys on the pair (client address, name) in Redis and fails closed: when Redis is unreachable, every resolve returns 503. The `rate-limiter-unavailable` alarm counts the `rate limiter unavailable` log lines in the log group of the generation.

## Telemetry and logs

The process exports metrics with `service.name=oxide-resolver` and `deployment.environment.name=<env>-<generation>`. The dashboard and the alarms in the `resolver-gateway` module filter on these two values. The host ships the container logs to the log group of the generation through the `awslogs` driver. The host role may write to every `/oxide/<env>*/resolver-service` group, so one launch template serves every generation.

## Capacity

One host serves one generation. A resolve costs tens of milliseconds of pairing work. The edge controls are CloudFront, the WAF, and the rate limiter. There is no concurrency cap and no provisioned capacity.

## Migration from the Lambda gateway

A generation that ran the Lambda gateway holds `aws_lambda_function.gateway` and `aws_lambda_permission.gateway_api` in its Terraform state. The pipeline refuses a plan that deletes a resource, so remove the function by hand before the first plan on this version. The example is the `fresh` generation of `staging`.

1. Initialize the generation root against its state:

   ```sh
   cd infra/environment
   terraform init -input=false \
     -backend-config="bucket=oxide-infra-tfstate-469938015483" \
     -backend-config="key=oxide-infra/staging/generations/fresh/terraform.tfstate" \
     -backend-config="region=us-east-1"
   ```

2. Forget the two Lambda resources:

   ```sh
   terraform state rm aws_lambda_function.gateway aws_lambda_permission.gateway_api
   ```

3. Delete the function. Lambda releases its VPC network interfaces some minutes later, and the security group of the gateway cannot go before that:

   ```sh
   aws lambda delete-function --region us-east-1 --function-name oxide-resolver-gateway-staging-fresh
   ```

4. Apply the bootstrap. The plan replaces the CloudFront origin, removes the HTTP API, the execution role, the gateway security group, and the two security group rules that admitted it to the store and the cache.
5. Save and apply a deployment plan. The label services step stages `oxide-resolver-service` and removes the old watcher unit.
