# resolver-gateway

Substrate for the elastic ENS CCIP gateway: the Lambda execution role, the fleet's egress-only security group, its log group plus rate-limiter-outage alarm, the HTTP API in front of it, and a CloudFront distribution in front of the API.

**The Lambda function is not created here.** Terraform provisions substrate only, and the function needs a container image that does not exist at bootstrap time. The desired deploy's `infra/environment` root creates and updates it. The API's integration therefore targets a *constructed* `live` alias ARN; API Gateway does not validate that the target exists, which is what breaks the chicken-and-egg.

Routes are explicit (`GET /{sender}/{data}`, `POST /`, `GET /health`) so a junk path 404s free at the edge instead of paying for an invoke. The stage's throttle is the outer cost cap: shed load 429s at the edge rather than burning invocations, and the rate/burst must satisfy Little's law against the function's reserved concurrency — the bootstrap asserts that.

CORS lives on the API because browser wallets fetch the gateway cross-origin (MetaMask's CCIP-Read) and the app sends no CORS headers itself.

CloudFront sits in front because HTTP APIs cannot associate a WAF Web ACL directly. The WAF Web ACL (`CLOUDFRONT` scope) carries the geo-block rule and is attached to the distribution. The distribution uses the AWS-managed `AllViewerAndCloudFrontHeaders-2022-06` origin-request policy so `CloudFront-Viewer-Address` reaches the origin — the gateway reads it as the unforgeable client IP for rate-limiter bucketing. Caching is disabled (`CachingDisabled` managed policy); the distribution is a WAF chassis, not a cache.

With `host_origin_domain` set, the distribution sends each resolve to an EC2 gateway host first and fails over to the API on a 5xx or connection failure. The host runs the same image in gateway mode on a larger instance than the Lambda memory quota allows, so it proves faster. An origin group forces the behavior to GET, HEAD, and OPTIONS, which is what EIP-3668 clients send for a `{data}` URL. Any Lambda invocation then means the host failed a request, and the `gateway-host-failover` alarm fires.

The alarm exists because failing closed makes a routine cache blip and a persistent misconfiguration (stale AUTH token, wrong endpoint) look identical from outside: in both, every resolve 503s.

## Inputs

`name`, `account_id`, `region`, `vpc_id`, `kms_key_arn`, `runtime_secret_arns` (required); `log_retention_days`, `alarm_sns_topic_arn`, `rate_limiter_alarm_threshold`, `throttle_rate`, `throttle_burst`, `integration_timeout_ms`, `geo_blocked_countries`, `host_origin_domain`, `host_origin_port`, `tags`.

## Outputs

`api_endpoint` (public CloudFront URL), `api_origin_endpoint` (internal API Gateway URL, used by the deploy smoke check), `api_execution_arn`, `function_name`, `execution_role_arn`, `security_group_id`.
