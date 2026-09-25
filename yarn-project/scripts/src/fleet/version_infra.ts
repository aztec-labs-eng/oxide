/**
 * The Terraform boundary of the per-version fleet (`infra/version`): one state per (deployment env, version) in the
 * account's `oxide-infra-tfstate-<account>` bucket.
 */

/** The resource addresses every fleet has; the HTTPS listener and the record exist only with a certificate. */
export const CORE_ADDRESSES: readonly string[] = [
  'aws_service_discovery_service.tee',
  'aws_launch_template.fleet',
  'aws_lb.fleet',
  'aws_wafv2_web_acl_association.fleet',
  'aws_lb_target_group.fleet',
  'aws_lb_listener.http',
  'aws_ecs_task_definition.router',
  'aws_ecs_service.router',
  'aws_lambda_function.registrar',
  'aws_lambda_permission.registrar_events',
  'aws_cloudwatch_event_rule.registrar',
  'aws_cloudwatch_event_target.registrar',
  'aws_autoscaling_group.fleet',
  'aws_autoscaling_lifecycle_hook.launch',
  'aws_autoscaling_lifecycle_hook.drain',
  'aws_cloudwatch_metric_alarm.registrar_errors',
  'aws_cloudwatch_metric_alarm.alb_5xx',
  'aws_cloudwatch_metric_alarm.discovery_stale',
  'aws_cloudwatch_metric_alarm.fee_juice_low',
];

export function versionStateKey(deploymentEnv: string, version: string): string {
  return `oxide-infra/${deploymentEnv}/versions/${version}/terraform.tfstate`;
}
