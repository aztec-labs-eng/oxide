#!/usr/bin/env bash
#
# Drill the five sanctions alarms in one deployment environment, and record the result.
#
#   oxide-resolver-watcher-sdn-screener-down-<env>   the resolver watcher stopped reporting an SDN list age
#   oxide-relayer-sdn-screener-down-<env>            every relayer stopped reporting an SDN list age
#   oxide-resolver-watcher-sipa-blocked-<env>        the resolver blocked a sanctioned SIPA
#   oxide-relayer-sipa-blocked-<env>                 the relayer blocked a sanctioned sweep
#   oxide-relayer-sipa-unscreenable-<env>            the relayer cannot screen a SIPA
#
# Terraform proves that these alarms exist. It does not prove that they work. Each one selects
# its metric with a Metrics Insights query or a log metric filter, and a wrong metric name or a
# wrong dimension set returns an EMPTY RESULT, not an error. `terraform validate` and
# `terraform plan` both pass, the alarm is created, it looks healthy, and it watches nothing.
# Three of the five use `notBreaching`, so a wrong selection sits in OK for ever and reports a
# compliance control as healthy. That failure is silent.
#
# The drill has three steps for each alarm.
#
#   bind    Run the alarm's own metric selection and require datapoints. This is the step that
#           matters: it proves the alarm watches a real series. An EMPTY result is decisive only
#           for an alarm whose series is always present, such as the two age alarms. For a count
#           alarm on a quiet environment, EMPTY is also what a correct selection returns, because
#           the series does not exist until the first event. Run `fire` to tell the two apart.
#   fire    Write two datapoints into the series the alarm reads, then wait for ALARM. Two,
#           because the awsemf exporter spends the first observation of a counter series on the
#           delta baseline. Only the three count alarms can be driven this way.
#   notify  Drive the alarm to ALARM with `set-alarm-state` and have a NAMED PERSON WHO IS NOT
#           THE AUTHOR confirm that the Slack message arrived.
#   reset   Drive the alarm back to OK. An injected datapoint leaves the alarm in ALARM until a
#           real evaluation replaces the state, which on a quiet environment does not come. Run
#           this after every `fire` and `notify`, or the alarm stays red and stops meaning
#           anything.
#
# CAUTION: `fire` and `notify` send real notifications to the environment's Slack channel.
# Tell the channel before you run either one.
#
# A transition into ALARM on MISSING data takes longer than one period, because CloudWatch waits
# for late data before it treats a period as missing. A probe alarm in staging on 2026-08-31
# measured 6.5 minutes on a 60-second period, so expect 10 to 15 minutes on the 300-second period
# these alarms use. A shorter expectation makes a correct alarm look broken. A transition driven
# by an injected datapoint is much faster: a `fire` run in staging on 2026-09-08 reached ALARM in
# 60 seconds.
#
# `set-alarm-state` needs an SSO Admin identity. The deploy role does not hold
# `cloudwatch:SetAlarmState`.
#
# Usage:
#   infra/scripts/alarm-drill.sh --deployment-env staging --step bind
#   infra/scripts/alarm-drill.sh --deployment-env staging --step fire --alarm relayer-sipa-blocked
#   infra/scripts/alarm-drill.sh --deployment-env staging --step notify --alarm resolver-sdn-screener-down
#   infra/scripts/alarm-drill.sh --deployment-env staging --step reset --alarm relayer-sipa-blocked

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TFVARS_DIR="$REPO_ROOT/infra/bootstrap/deployment-envs"

DEPLOYMENT_ENV=""
STEP=""
ALARM=""
WAIT_SECONDS=900

usage() {
  sed -n '2,45p' "${BASH_SOURCE[0]}" | sed 's/^#\{1,2\} \{0,1\}//'
  exit "${1:-1}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --deployment-env) DEPLOYMENT_ENV="$2"; shift 2 ;;
    --step) STEP="$2"; shift 2 ;;
    --alarm) ALARM="$2"; shift 2 ;;
    --wait-seconds) WAIT_SECONDS="$2"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done

[ -n "$DEPLOYMENT_ENV" ] || { echo "--deployment-env is required" >&2; usage; }
case "$STEP" in
  bind|fire|notify|reset) ;;
  *) echo "--step must be bind, fire, notify or reset" >&2; usage ;;
esac

TFVARS="$TFVARS_DIR/${DEPLOYMENT_ENV}.tfvars"
[ -f "$TFVARS" ] || { echo "no deployment env at $TFVARS" >&2; exit 1; }

# The account and the region come from the same tfvars file the bootstrap applies, so the drill
# cannot reach an environment the caller did not name.
EXPECTED_ACCOUNT="$(sed -n 's/^account_id[[:space:]]*=[[:space:]]*"\([0-9]\{12\}\)".*/\1/p' "$TFVARS")"
REGION="$(sed -n 's/^region[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$TFVARS")"
[ -n "$EXPECTED_ACCOUNT" ] || { echo "no account_id in $TFVARS" >&2; exit 1; }
[ -n "$REGION" ] || { echo "no region in $TFVARS" >&2; exit 1; }
export AWS_DEFAULT_REGION="$REGION"

ACTUAL_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
if [ "$ACTUAL_ACCOUNT" != "$EXPECTED_ACCOUNT" ]; then
  echo "refusing to drill: the session is on account $ACTUAL_ACCOUNT, $DEPLOYMENT_ENV is $EXPECTED_ACCOUNT" >&2
  exit 1
fi

# name | alarm name | injection target
#
# The target is where `fire` writes its two datapoints.
#
#   derive   The alarm names a namespace and a metric, so read the target from the alarm itself.
#   none     The fault needs a stopped service, so `fire` does not drive it. `bind` still proves
#            the selection and `notify` still proves the delivery.
#   <ns>;<metric>;<name>=<value>,<name>=<value>...
#            The alarm selects with a Metrics Insights query, which names no single series. The
#            dimensions MUST match the query's SCHEMA() clause and its WHERE filter exactly, or
#            the written datapoint lands in a series the alarm does not read. `put-metric-data`
#            takes them as one comma-separated list of `name=value`, not as `Name=,Value=` pairs.
DRILLS="
resolver-sdn-screener-down|oxide-resolver-watcher-sdn-screener-down-${DEPLOYMENT_ENV}|none
relayer-sdn-screener-down|oxide-relayer-sdn-screener-down-${DEPLOYMENT_ENV}|none
resolver-sipa-blocked|oxide-resolver-watcher-sipa-blocked-${DEPLOYMENT_ENV}|derive
relayer-sipa-blocked|oxide-relayer-sipa-blocked-${DEPLOYMENT_ENV}|derive
relayer-sipa-unscreenable|oxide-relayer-sipa-unscreenable-${DEPLOYMENT_ENV}|Oxide;oxide.relayer.sweep.count;deployment.environment.name=${DEPLOYMENT_ENV},service.name=oxide-relayer,service.version=drill,oxide.relayer.outcome=deferred,oxide.relayer.defer_reason=unscreenable
"

if [ -n "$ALARM" ] && ! printf '%s' "$DRILLS" | grep -q "^${ALARM}|"; then
  echo "unknown --alarm $ALARM; the drills are:" >&2
  printf '%s' "$DRILLS" | sed -n 's/^\([^|]\{1,\}\)|.*/  \1/p' >&2
  exit 1
fi

selected_drills() {
  echo "$DRILLS" | while IFS='|' read -r name alarm_name injection; do
    [ -n "$name" ] || continue
    if [ -z "$ALARM" ] || [ "$ALARM" = "$name" ]; then
      printf '%s|%s|%s\n' "$name" "$alarm_name" "$injection"
    fi
  done
}

alarm_json() {
  aws cloudwatch describe-alarms --alarm-names "$1" --query 'MetricAlarms[0]' --output json
}

# Runs the alarm's own selection over the last hour and reports how many datapoints came back.
# An alarm whose selection returns nothing is watching nothing, whatever state it displays.
bind_one() {
  local name="$1" alarm_name="$2"
  local spec query start end count
  spec="$(alarm_json "$alarm_name")"
  if [ "$spec" = "null" ]; then
    printf 'bind %-28s MISSING     no such alarm\n' "$name"
    return 1
  fi
  start="$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)"
  end="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  query="$(python3 - "$spec" <<'PY'
import json, sys
alarm = json.loads(sys.argv[1])
queries = alarm.get("Metrics") or []
if queries:
    out = []
    for q in queries:
        entry = {"Id": q["Id"], "ReturnData": True, "Period": q.get("Period", 300)}
        if "Expression" in q:
            entry["Expression"] = q["Expression"]
        else:
            m = q["MetricStat"]
            entry["MetricStat"] = m
        out.append(entry)
    print(json.dumps(out))
else:
    print(json.dumps([{
        "Id": "probe",
        "ReturnData": True,
        "MetricStat": {
            "Metric": {
                "Namespace": alarm["Namespace"],
                "MetricName": alarm["MetricName"],
                "Dimensions": alarm.get("Dimensions", []),
            },
            "Period": alarm.get("Period", 300),
            "Stat": alarm.get("Statistic", "Sum"),
        },
    }]))
PY
)"
  count="$(aws cloudwatch get-metric-data --metric-data-queries "$query" \
    --start-time "$start" --end-time "$end" \
    --query 'length(MetricDataResults[0].Values)' --output text)"
  if [ "$count" = "0" ]; then
    printf 'bind %-28s EMPTY       the selection returned no datapoint in the last hour\n' "$name"
    return 1
  fi
  printf 'bind %-28s OK          %s datapoints in the last hour\n' "$name" "$count"
}

# Two datapoints, one minute apart: the awsemf exporter spends the first observation of a new
# counter series on the delta baseline, so one datapoint can leave the alarm in OK.
fire_one() {
  local name="$1" alarm_name="$2" injection="$3"
  if [ "$injection" = "none" ]; then
    printf 'fire %-28s SKIPPED     needs a stopped service; see the manual steps in this file\n' "$name"
    return 0
  fi
  local namespace metric dimensions spec
  if [ "$injection" = "derive" ]; then
    spec="$(alarm_json "$alarm_name")"
    namespace="$(python3 -c 'import json,sys; a=json.loads(sys.argv[1]); print(a["Namespace"] or "")' "$spec")"
    metric="$(python3 -c 'import json,sys; a=json.loads(sys.argv[1]); print(a["MetricName"] or "")' "$spec")"
    dimensions="$(python3 -c '
import json, sys
a = json.loads(sys.argv[1])
print(",".join(f"{d[\"Name\"]}={d[\"Value\"]}" for d in a.get("Dimensions", [])))' "$spec")"
    if [ -z "$namespace" ] || [ "$namespace" = "None" ]; then
      printf 'fire %-28s NO TARGET   alarm selects with a query; give this row an explicit target\n' "$name"
      return 1
    fi
  else
    namespace="${injection%%;*}"
    metric="$(echo "$injection" | cut -d';' -f2)"
    dimensions="$(echo "$injection" | cut -d';' -f3-)"
  fi
  local args=(--namespace "$namespace" --metric-name "$metric" --value 1 --unit Count)
  [ -n "$dimensions" ] && args+=(--dimensions "$dimensions")
  if ! aws cloudwatch put-metric-data "${args[@]}"; then
    printf 'fire %-28s REJECTED    put-metric-data refused the target %s/%s\n' "$name" "$namespace" "$metric"
    return 1
  fi
  sleep 60
  aws cloudwatch put-metric-data "${args[@]}"
  printf 'fire %-28s SENT        two datapoints into %s/%s\n' "$name" "$namespace" "$metric"
  await_state "$name" "$alarm_name" ALARM
}

notify_one() {
  local name="$1" alarm_name="$2"
  aws cloudwatch set-alarm-state --alarm-name "$alarm_name" --state-value ALARM \
    --state-reason "alarm drill $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'notify %-26s SENT        confirm the Slack message with a named person who is not the author\n' "$name"
}

reset_one() {
  local name="$1" alarm_name="$2"
  aws cloudwatch set-alarm-state --alarm-name "$alarm_name" --state-value OK \
    --state-reason "alarm drill finished $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'reset %-27s OK          state cleared; the next real evaluation owns it again\n' "$name"
}

await_state() {
  local name="$1" alarm_name="$2" want="$3" waited=0 state
  while [ "$waited" -lt "$WAIT_SECONDS" ]; do
    state="$(aws cloudwatch describe-alarms --alarm-names "$alarm_name" \
      --query 'MetricAlarms[0].StateValue' --output text)"
    if [ "$state" = "$want" ]; then
      printf '     %-28s %-11s after %ss\n' "$name" "$state" "$waited"
      return 0
    fi
    sleep 30
    waited=$((waited + 30))
  done
  printf '     %-28s TIMEOUT     still %s after %ss\n' "$name" "$state" "$WAIT_SECONDS"
  return 1
}

echo "deployment env: $DEPLOYMENT_ENV   account: $ACTUAL_ACCOUNT   region: $REGION   step: $STEP"
failed=0
while IFS='|' read -r name alarm_name injection; do
  [ -n "$name" ] || continue
  status=0
  case "$STEP" in
    bind) bind_one "$name" "$alarm_name" || status=$? ;;
    fire) fire_one "$name" "$alarm_name" "$injection" || status=$? ;;
    notify) notify_one "$name" "$alarm_name" || status=$? ;;
    reset) reset_one "$name" "$alarm_name" || status=$? ;;
  esac
  [ "$status" -eq 0 ] || failed=1
done <<< "$(selected_drills)"
exit "$failed"

# Manual steps, for the two alarms no injected datapoint can drive.
#
# Both services are systemd units on EC2 hosts, not ECS tasks. The
# `aws ecs update-service --desired-count 0` pattern in modules/otel-collector/README.md is right
# for the collector and wrong for these two.
#
#   resolver-sdn-screener-down
#     aws ssm start-session --target <svc host instance id>
#     sudo systemctl stop oxide-resolver-watcher.service
#     # wait for ALARM, then
#     sudo systemctl start oxide-resolver-watcher.service
#
#   relayer-sdn-screener-down
#     The alarm holds every version in one series, so one reporting relayer keeps it OK. Stop the
#     unit on EVERY running version.
#     aws ssm start-session --target <relayer host instance id>
#     sudo systemctl stop oxide-relayer.service
#     # wait for ALARM, then
#     sudo systemctl start oxide-relayer.service
