# relayer-host

Reusable substrate for the per-version relayer hosts: the EC2 host role and instance profile (SSM Run Command plus ECR read for the image pull), the security group (SSH and egress only — the relayer has no inbound listener), and a launch template (Docker, IMDSv2, encrypted root volume). It also holds the relayer dashboard and the three relayer sanctions-screening alarms.

**No instance runs here.** Terraform provisions substrate only. The per-version relayer step (`deploy/relayer-stage.sh`) calls `ec2:RunInstances` against this template and launches one small host per version (`oxide-relayer-<deployment-env>-<version>-host`), so relayers for two versions run side by side during a migration; the version teardown terminates it. The launch itself needs `ec2:RunInstances` plus a scoped `iam:PassRole` on the instance profile. That step does more than launch: it pushes the image to ECR, discovers and waits on the instance, and stages the unit over SSM, so the deploy role holds those rights too.

The alarm queries hold every version in one series, so `oxide-relayer-sdn-screener-down-<env>` reports that no relayer host in the deployment env reaches CloudWatch. A single dead relayer is visible on the `SDN list age (s)` widget, which keeps the per-version breakdown, and not in the alarm.

## Interim state: the alarms notify nobody

The alarms publish to `oxide-resolver-budget-<env>`. The checked-in configuration manages no subscriber for that topic: `budget_alert_email` is unset in every deployment env, so Terraform creates no subscription. A hand-made subscription in the console would not appear here, so verify the live topic with `aws sns list-subscriptions-by-topic` before you rely on this. That check ran against staging on 2026-08-31, and `oxide-resolver-budget-staging` and `oxide-tee-fleet-alarms-staging` both returned zero subscriptions. Where no subscriber exists, CloudWatch runs the alarm action and the topic accepts the message, but the message reaches no operator.

Until a subscriber exists, the three alarms in this module are detection and alarm history, not a notification control. They evaluate, they change state, and `aws cloudwatch describe-alarms` and `aws cloudwatch describe-alarm-history` report what happened. Nobody is told. Do not record them as a notification control in a compliance document.

The cost is already visible. On 2026-08-31 the alarm `oxide-tee-staging-v5-tee-routable` was in ALARM, and it entered that state on 2026-08-26. Nobody was told for five days, because its topic has no subscriber.

## Alarm drill

The module carries three alarms: `oxide-relayer-sdn-screener-down-<env>`, `oxide-relayer-sipa-blocked-<env>` and `oxide-relayer-sipa-unscreenable-<env>`. Run this drill after an apply that adds or changes them.

Step 1 is the important one. Each alarm selects its metric with a Metrics Insights query, and a query with a wrong metric name or a wrong dimension set returns an empty result rather than an error. `terraform validate` and `terraform plan` both pass on such a query. The alarm is then created and watches nothing. What an operator then sees depends on the missing-data policy. The two `SUM` alarms use `notBreaching`, so they read OK and a broken compliance control looks healthy. The age alarm uses `breaching`, so it reads ALARM for ever; that is loud, but it is not evidence that the binding is right.

Expect 10 to 15 minutes for a state change, not 5. CloudWatch waits for late data before it treats a period as missing, so a state change takes longer than one period. A probe alarm in staging measured this on 2026-08-31: with a 60-second period and one evaluation period, the last datapoint arrived at 17:41:56Z and the state changed to ALARM at 17:48:28Z, about 6.5 minutes. The alarms in this drill use a 300-second period. The same probe confirmed that CloudWatch treats an empty Metrics Insights result as missing data, so `treat_missing_data` governs what an unbound alarm reads.

An SSO Admin runs step 5. The deploy role holds no `cloudwatch:SetAlarmState`, and its alarm permissions are scoped to `oxide-tee-*`.

1. **Confirm the binding.** Each query must match a series that exists, with exactly the dimensions the query names.

   ```sh
   aws cloudwatch list-metrics --namespace Oxide \
     --metric-name oxide.relayer.sdn_list.age \
     --dimensions Name=service.name,Value=oxide-relayer \
                  Name=deployment.environment.name,Value=<env>
   ```

   Expect one entry for each running `service.version`, each with the three dimensions `deployment.environment.name`, `service.name` and `service.version`. An empty result means the alarm watches nothing.

   Repeat for `oxide.relayer.sweep.count` with `--dimensions Name=oxide.relayer.outcome,Value=blocked`, and again with `Name=oxide.relayer.outcome,Value=deferred Name=oxide.relayer.defer_reason,Value=unscreenable`. An empty result is normal in a deployment env that never blocked a SIPA; steps 3 and 4 create the series.

2. **Drill the screener-down alarm with a real fault.** The relayer is a systemd unit on its host, not an ECS task. Stop every running version, because the alarm holds all versions in one series.

   Caution: the relayer sweeps every funded SIPA and settles every withdrawal. Stop it in a test deployment env only.

   ```sh
   aws ec2 describe-instances \
     --filters Name=tag:oxide:tier,Values=relayer-host Name=instance-state-name,Values=running \
     --query 'Reservations[].Instances[].[InstanceId,Tags[?Key==`Name`].Value|[0]]' --output text
   aws ssm start-session --target <instance-id>
   sudo systemctl stop oxide-relayer
   ```

   Wait 10 to 15 minutes: the alarm reads one 5-minute period and treats the empty result as breaching, and CloudWatch waits for late data before it calls that period missing. Confirm `oxide-relayer-sdn-screener-down-<env>` reads ALARM. Then `sudo systemctl start oxide-relayer` on each host and confirm the return to OK.

3. **Drill the blocked-SIPA alarm with injected datapoints.** A real sanctions block needs a sanctioned funder, so this step proves the alarm and not the emit path. The emit path carries its own unit tests, and the `Deposit sweeps by outcome` widget already displays the counter.

   ```sh
   for _ in 1 2; do
     aws cloudwatch put-metric-data --namespace Oxide \
       --metric-name oxide.relayer.sweep.count --unit Count --value 1 \
       --dimensions service.name=oxide-relayer,deployment.environment.name=<env>,service.version=<version>,oxide.relayer.outcome=blocked
   done
   ```

   Use the `service.version` step 1 reported. Confirm `oxide-relayer-sipa-blocked-<env>` reads ALARM within about 10 minutes, and returns to OK 10 to 15 minutes after the last datapoint.

   `put-metric-data` writes to CloudWatch directly and bypasses the `awsemf` exporter, so both datapoints count.

   A real block behaves differently, and the drill does not prove that path. The exporter spends the first observation of a new counter series on its delta baseline, and one 60-second export carries one cumulative value, so every block before the first export of that series goes with the baseline. A first and only blocked SIPA can therefore stay invisible. Do not write, here or in a compliance document, that one blocked SIPA raises this alarm. The relayer store holds the complete record.

4. **Drill the unscreenable alarm with injected datapoints.** Use the method of step 3, with the deferred outcome and the unscreenable defer reason. It proves the alarm, not the emit path.

   ```sh
   for _ in 1 2; do
     aws cloudwatch put-metric-data --namespace Oxide \
       --metric-name oxide.relayer.sweep.count --unit Count --value 1 \
       --dimensions service.name=oxide-relayer,deployment.environment.name=<env>,service.version=<version>,oxide.relayer.outcome=deferred,oxide.relayer.defer_reason=unscreenable
   done
   ```

   Confirm `oxide-relayer-sipa-unscreenable-<env>` reads ALARM within about 10 minutes, and returns to OK 10 to 15 minutes after the last datapoint.

   **Real-fault variant, optional.** This variant exercises the emit path as well as the alarm.

   Caution: this variant edits the relayer's state database. Run it in a test deployment env only, and restore the rows in the same session.

   The relayer defers a sweep as unscreenable for two faults: `known_sipas` holds no `discovery_l1_block` for the SIPA, or `sipa_funders` holds no funder for it. The variant drills the second fault.

   The launch template installs Docker and jq only, so install a SQLite client first. The state file path is scoped to the deployment's portal, so read it from the relayer's environment file rather than assume it.

   ```sh
   sudo dnf -y install sqlite
   db="$(sudo sed -n 's/^OXIDE_RELAYER_STATE_PATH=//p' /etc/default/oxide-relayer | head -1)"
   sudo sqlite3 "$db" "SELECT p.sipa FROM pending_sipa_sweeps p
     JOIN known_sipas k ON k.sipa = p.sipa
     JOIN sipa_funders f ON f.sipa = p.sipa LIMIT 1;"
   ```

   The row must hold a pending sweep for a SIPA that the relayer can screen today: an empty result means no such row exists, and the variant cannot run. Fund a SIPA in the test deployment env, let one sweep poll complete, and run the query again. Use the injected-datapoint drill above if that is not practical.

   A deletion alone is not enough. The screen cursor trails the L1 tip by the 64-block reorg holdback, so the next screen re-reads that window and records the funder again. Move the cursor above the tip in the same statement, and the next screen reads no range at all.

   ```sh
   sudo systemctl stop oxide-relayer
   sudo sqlite3 "$db" "
     UPDATE known_sipas SET screened_through_l1_block = '99999999' WHERE sipa = '<sipa>';
     DELETE FROM sipa_funders WHERE sipa = '<sipa>';"
   sudo systemctl start oxide-relayer
   ```

   The relayer retries a deferred sweep after the sweep retry backoff, 30 seconds by default, and the collector exports every 60 seconds. Wait for an observation after the first export of that series rather than count polls, then allow 10 to 15 minutes for the alarm to change state. Confirm `oxide-relayer-sipa-unscreenable-<env>` reads ALARM. To restore, stop the unit, clear the screen cursor so the next screen rescans the lookback window below the discovery block and rebuilds the index (`UPDATE known_sipas SET screened_through_l1_block = NULL WHERE sipa = '<sipa>';`), and start the unit.

5. **Confirm the action path.** An SSO Admin runs this step.

   ```sh
   aws cloudwatch set-alarm-state --alarm-name oxide-relayer-sipa-blocked-<env> \
     --state-value ALARM --state-reason "alarm drill"
   aws cloudwatch describe-alarm-history --alarm-name oxide-relayer-sipa-blocked-<env> \
     --history-item-type Action --max-records 5
   ```

   The history must hold an action record against the SNS topic. Then set the state back to `OK`; the next evaluation overwrites a hand-set state in any case.

## Inputs

`name`, `key_name`, `deployment_env_name`, `region` (required); `instance_type` (default `t3.small`), `vpc_id`, `ami_id`, `associate_public_ip`, `allowed_ssh_cidr`, `root_volume_size_gb`, `root_volume_kms_key_id`, `alarm_sns_topic_arn`, `tags`.

## Outputs

`launch_template_id`, `launch_template_arn`, `security_group_id`, `host_role_name`, `host_role_arn`, `instance_profile_name`, `instance_profile_arn`.
