# resolver-gateway

Substrate for the elastic ENS CCIP gateway: the Lambda execution role, the fleet's egress-only security group, its log group plus rate-limiter-outage alarm, the HTTP API in front of it, and a CloudFront distribution in front of the API. It also holds the two resolver watcher sanctions-screening alarms, which watch a different process but bind to the same dimension sets and the same `WHERE` filter as the resolver dashboard in this module.

**The Lambda function is not created here.** Terraform provisions substrate only, and the function needs a container image that does not exist at bootstrap time — `deploy/resolver-gateway-stage.sh` creates and updates it imperatively. The API's integration therefore targets a *constructed* function ARN; API Gateway does not validate that the target exists, which is what breaks the chicken-and-egg.

Routes are explicit (`GET /{sender}/{data}`, `POST /`, `GET /health`) so a junk path 404s free at the edge instead of paying for an invoke. The stage's throttle is the outer cost cap: shed load 429s at the edge rather than burning invocations, and the rate/burst must satisfy Little's law against the function's reserved concurrency — the bootstrap asserts that.

CORS lives on the API because browser wallets fetch the gateway cross-origin (MetaMask's CCIP-Read) and the app sends no CORS headers itself.

CloudFront sits in front because HTTP APIs cannot associate a WAF Web ACL directly. The WAF Web ACL (`CLOUDFRONT` scope) carries the geo-block rule and is attached to the distribution. The distribution uses the AWS-managed `AllViewerAndCloudFrontHeaders-2022-06` origin-request policy so `CloudFront-Viewer-Address` reaches the origin — the gateway reads it as the unforgeable client IP for rate-limiter bucketing. Caching is disabled (`CachingDisabled` managed policy); the distribution is a WAF chassis, not a cache.

The rate-limiter-outage alarm exists because failing closed makes a routine cache blip and a persistent misconfiguration (stale AUTH token, wrong endpoint) look identical from outside: in both, every resolve 503s.

## Interim state: the alarms notify nobody

The alarms publish to `oxide-resolver-budget-<env>`. The checked-in configuration manages no subscriber for that topic: `budget_alert_email` is unset in every deployment env, so Terraform creates no subscription. A hand-made subscription in the console would not appear here, so verify the live topic with `aws sns list-subscriptions-by-topic` before you rely on this. That check ran against staging on 2026-08-31, and `oxide-resolver-budget-staging` and `oxide-tee-fleet-alarms-staging` both returned zero subscriptions. Where no subscriber exists, CloudWatch runs the alarm action and the topic accepts the message, but the message reaches no operator.

Until a subscriber exists, the three alarms in this module are detection and alarm history, not a notification control. They evaluate, they change state, and `aws cloudwatch describe-alarms` and `aws cloudwatch describe-alarm-history` report what happened. Nobody is told. Do not record them as a notification control in a compliance document.

The cost is already visible. On 2026-08-31 the alarm `oxide-tee-staging-v5-tee-routable` was in ALARM, and it entered that state on 2026-08-26. Nobody was told for five days, because its topic has no subscriber.

## Alarm drill

The module carries three alarms: `oxide-<name>-rate-limiter-unavailable`, and the two resolver watcher sanctions-screening alarms `oxide-resolver-watcher-sdn-screener-down-<env>` and `oxide-resolver-watcher-sipa-blocked-<env>`. This drill covers the two sanctions-screening alarms. Run it after an apply that adds or changes them.

Step 1 is the important one. Each alarm selects its metric with a Metrics Insights query, and a query with a wrong metric name or a wrong dimension set returns an empty result rather than an error. `terraform validate` and `terraform plan` both pass on such a query. The alarm is then created and watches nothing. What an operator then sees depends on the missing-data policy. `-sipa-blocked-` uses `notBreaching`, so it reads OK and a broken compliance control looks healthy. `-sdn-screener-down-` uses `breaching`, so it reads ALARM for ever; that is loud, but it is not evidence that the binding is right.

Expect 10 to 15 minutes for a state change, not 5. CloudWatch waits for late data before it treats a period as missing, so a state change takes longer than one period. A probe alarm in staging measured this on 2026-08-31: with a 60-second period and one evaluation period, the last datapoint arrived at 17:41:56Z and the state changed to ALARM at 17:48:28Z, about 6.5 minutes. The alarms in this drill use a 300-second period. The same probe confirmed that CloudWatch treats an empty Metrics Insights result as missing data, so `treat_missing_data` governs what an unbound alarm reads.

An SSO Admin runs step 4. The deploy role holds no `cloudwatch:SetAlarmState`, and its alarm permissions are scoped to `oxide-tee-*`.

1. **Confirm the binding.** Each query must match a series that exists, with exactly the dimensions the query names.

   ```sh
   aws cloudwatch list-metrics --namespace Oxide \
     --metric-name oxide.resolver.sdn_list.age \
     --dimensions Name=service.name,Value=oxide-resolver-watcher \
                  Name=deployment.environment.name,Value=<env>
   ```

   Expect one entry for each running `service.version`, each with the three dimensions `deployment.environment.name`, `service.name` and `service.version`. An empty result means the alarm watches nothing.

   Repeat for `oxide.resolver.broadcast.count` with `--dimensions Name=oxide.resolver.broadcast_outcome,Value=blocked`. An empty result is normal in a deployment env that never blocked a SIPA; step 3 creates the series.

2. **Drill the screener-down alarm with a real fault.** The watcher is a systemd unit on the service host, not an ECS task.

   Caution: the watcher screens and broadcasts every funded SIPA. Stop it in a test deployment env only.

   ```sh
   instance="$(aws ec2 describe-instances \
     --filters Name=tag:Name,Values=oxide-svc-<env>-host Name=instance-state-name,Values=running \
     --query 'Reservations[].Instances[].InstanceId' --output text)"
   aws ssm start-session --target "$instance"
   sudo systemctl stop oxide-resolver-watcher
   ```

   Wait 10 to 15 minutes: the alarm reads one 5-minute period and treats the empty result as breaching, and CloudWatch waits for late data before it calls that period missing. Confirm `oxide-resolver-watcher-sdn-screener-down-<env>` reads ALARM. Then `sudo systemctl start oxide-resolver-watcher` and confirm the return to OK.

3. **Drill the blocked-SIPA alarm with injected datapoints.** A real sanctions block needs a sanctioned funder, so this step proves the alarm and not the emit path. The emit path carries its own unit tests, and the `Broadcasts by outcome` widget already displays the counter.

   ```sh
   for _ in 1 2; do
     aws cloudwatch put-metric-data --namespace Oxide \
       --metric-name oxide.resolver.broadcast.count --unit Count --value 1 \
       --dimensions service.name=oxide-resolver-watcher,deployment.environment.name=<env>,service.version=<version>,oxide.resolver.broadcast_outcome=blocked
   done
   ```

   Use the `service.version` step 1 reported. Confirm `oxide-resolver-watcher-sipa-blocked-<env>` reads ALARM within about 10 minutes, and returns to OK 10 to 15 minutes after the last datapoint.

   `put-metric-data` writes to CloudWatch directly and bypasses the `awsemf` exporter, so both datapoints count.

   A real block behaves differently, and the drill does not prove that path. The exporter spends the first observation of a new counter series on its delta baseline, and one 60-second export carries one cumulative value, so every block before the first export of that series goes with the baseline. A first and only blocked SIPA can therefore stay invisible. Do not write, here or in a compliance document, that one blocked SIPA raises this alarm. The resolution store holds the complete record.

4. **Confirm the action path.** An SSO Admin runs this step.

   ```sh
   aws cloudwatch set-alarm-state --alarm-name oxide-resolver-watcher-sipa-blocked-<env> \
     --state-value ALARM --state-reason "alarm drill"
   aws cloudwatch describe-alarm-history --alarm-name oxide-resolver-watcher-sipa-blocked-<env> \
     --history-item-type Action --max-records 5
   ```

   The history must hold an action record against the SNS topic. Then set the state back to `OK`; the next evaluation overwrites a hand-set state in any case.

## Inputs

`name`, `account_id`, `region`, `vpc_id`, `kms_key_arn`, `runtime_secret_arns` (required); `log_retention_days`, `alarm_sns_topic_arn`, `rate_limiter_alarm_threshold`, `throttle_rate`, `throttle_burst`, `integration_timeout_ms`, `geo_blocked_countries`, `tags`.

## Outputs

`api_endpoint` (public CloudFront URL), `api_origin_endpoint` (internal API Gateway URL, used by the deploy smoke check), `api_execution_arn`, `function_name`, `execution_role_arn`, `security_group_id`.
