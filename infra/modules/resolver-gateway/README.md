# resolver-gateway

The public front and the alarm set for `resolver-service`: a CloudFront distribution that terminates TLS for the ENS CCIP gateway, the log group the host ships container logs to, and the resolver's gateway and watcher alarms.

**The service is not created here.** It runs as the `oxide-resolver-service` systemd unit on a service host, staged over SSM by the deploy: the canonical pipeline stages one per runtime generation, `deploy/deployment-env-services-stage.sh` one on the shared host. One process serves both halves — the CCIP gateway and the deposit watcher — so this module owns no compute. The bootstrap instantiates the module once for the shared host and once per runtime generation, each pointed at its own host's Elastic IP.

CloudFront gives trusted HTTPS on the default `*.cloudfront.net` certificate with no custom domain, no ACM and no Route 53. It forwards plain HTTP to the host's Elastic IP public DNS: the host holds no certificate, and its security group admits only CloudFront's origin-facing prefix list on the resolver port, so there is no direct-client bypass. The origin is a DNS name rather than an address because CloudFront custom origins require one; the name is derived from the EIP at allocation time, so it is stable before any instance exists.

The WAF Web ACL (`CLOUDFRONT` scope) carries the geo-block rule and attaches to the distribution. The origin-request policy whitelists `CloudFront-Viewer-Address`, which CloudFront sets itself and strips any client-supplied copy of — the gateway reads it as the unforgeable client IP for rate-limiter bucketing. Without it every viewer behind one POP would share a bucket. Caching is disabled (`CachingDisabled` managed policy): every resolve must reach the origin, since each one mints a fresh SIPA.

CORS is stamped at the edge because browser wallets fetch the gateway cross-origin (MetaMask's CCIP-Read) and send `Origin: null` from sandboxed contexts, which an origin-side CORS implementation ignores.

The rate-limiter alarm exists because failing closed makes a routine cache blip and a persistent misconfiguration (stale AUTH token, wrong endpoint) look identical from outside: in both, every resolve 503s.

## Inputs

`name`, `region`, `deployment_env_name`, `origin_domain`, `origin_http_port`, `failed_request_threshold`, `failed_request_window_minutes`, `watcher_telemetry_missing_minutes`, `watcher_broadcast_failure_threshold`, `watcher_broadcast_failure_window_minutes` (required); `log_retention_days`, `alarm_sns_topic_arn`, `rate_limiter_alarm_threshold`, `watcher_stall_threshold_seconds`, `fee_juice_low_threshold`, `geo_blocked_countries`, `tags`.

## Outputs

`api_endpoint` (public CloudFront URL), `cloudfront_distribution_id`, `cloudfront_domain_name`, `log_group_name`.
