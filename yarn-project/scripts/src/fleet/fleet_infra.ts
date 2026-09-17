import { removeAllInstances } from '@oxide/deploy-lib/cloudmap.js';
import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import type { FleetShared } from '@oxide/deploy-lib/state.js';

import {
  AutoScalingClient,
  CreateAutoScalingGroupCommand,
  DeleteAutoScalingGroupCommand,
  DescribeAutoScalingGroupsCommand,
  EnableMetricsCollectionCommand,
  PutLifecycleHookCommand,
  UpdateAutoScalingGroupCommand,
} from '@aws-sdk/client-auto-scaling';
import {
  CloudWatchClient,
  DeleteAlarmsCommand,
  DescribeAlarmsCommand,
  PutCompositeAlarmCommand,
  PutMetricAlarmCommand,
} from '@aws-sdk/client-cloudwatch';
import {
  CreateLaunchTemplateCommand,
  CreateLaunchTemplateVersionCommand,
  DeleteLaunchTemplateCommand,
  DescribeLaunchTemplateVersionsCommand,
  DescribeLaunchTemplatesCommand,
  DescribeSubnetsCommand,
  EC2Client,
  type RequestLaunchTemplateData,
} from '@aws-sdk/client-ec2';
import {
  CreateServiceCommand,
  DeleteServiceCommand,
  DescribeServicesCommand,
  ECSClient,
  RegisterTaskDefinitionCommand,
  UpdateServiceCommand,
} from '@aws-sdk/client-ecs';
import {
  type Action,
  CreateListenerCommand,
  CreateLoadBalancerCommand,
  CreateTargetGroupCommand,
  DeleteListenerCommand,
  DeleteLoadBalancerCommand,
  DeleteTargetGroupCommand,
  DescribeListenersCommand,
  DescribeLoadBalancersCommand,
  DescribeTargetGroupsCommand,
  ElasticLoadBalancingV2Client,
  ModifyListenerCommand,
  ModifyLoadBalancerAttributesCommand,
  ModifyTargetGroupAttributesCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import {
  DeleteRuleCommand,
  EventBridgeClient,
  PutRuleCommand,
  PutTargetsCommand,
  RemoveTargetsCommand,
} from '@aws-sdk/client-eventbridge';
import {
  AddPermissionCommand,
  CreateFunctionCommand,
  DeleteFunctionCommand,
  GetFunctionCommand,
  LambdaClient,
  UpdateFunctionCodeCommand,
  UpdateFunctionConfigurationCommand,
  waitUntilFunctionActiveV2,
  waitUntilFunctionUpdatedV2,
} from '@aws-sdk/client-lambda';
import {
  ChangeResourceRecordSetsCommand,
  ListResourceRecordSetsCommand,
  Route53Client,
} from '@aws-sdk/client-route-53';
import {
  CreateServiceCommand as CreateCloudMapServiceCommand,
  DeleteServiceCommand as DeleteCloudMapServiceCommand,
  ListServicesCommand,
  ServiceDiscoveryClient,
} from '@aws-sdk/client-servicediscovery';
import {
  AssociateWebACLCommand,
  GetWebACLForResourceCommand,
  WAFNonexistentItemException,
  WAFV2Client,
} from '@aws-sdk/client-wafv2';

/**
 * Per-version fleet resources, created by 01-enclave-fleet and deleted by teardown. Everything is
 * name-derived from (deployment env, version) so create and delete agree without threading state:
 *
 *   ASG + launch template      oxide-tee-<deployment-env>-<version>
 *   ALB + target group         oxide-tee-<deployment-env>-<version>   (name cap is 32 chars)
 *   Cloud Map service          tee-<version>               (inside the shared namespace)
 *   router ECS service         oxide-tee-router-<deployment-env>-<version>
 *   registrar Lambda + rule    oxide-tee-registrar-<deployment-env>-<version>
 *
 * Each ensure* is idempotent: create-or-adopt, so a re-run converges instead of failing.
 */

// Attaching a Lambda to a VPC provisions ENIs, which on a first attachment routinely outlasts the
// SDK waiter default; the update itself succeeds regardless, so only the waiting needs the headroom.
const LAMBDA_SETTLE_SECONDS = 900;

/** Order-insensitive comparison, for AWS list fields that come back in arbitrary order. */
function sameSet(a: string[] | undefined, b: string[]): boolean {
  return a !== undefined && a.length === b.length && [...a].sort().join() === [...b].sort().join();
}

export const LAUNCH_HOOK_NAME = 'oxide-registrar';
export const DRAIN_HOOK_NAME = 'oxide-drain';

const HTTPS_REQUIRED: Action = {
  Type: 'fixed-response',
  FixedResponseConfig: {
    StatusCode: '403',
    ContentType: 'application/json',
    MessageBody: '{"error":"https-required"}',
  },
};

export interface FleetHttpsConfig {
  certificateArn: string;
  hostedZoneId: string;
  domainName: string;
  hostname: string;
}

/** Resolve the three account-owned HTTPS handles as one atomic capability. */
export function resolveFleetHttpsConfig(
  shared: FleetShared,
  version: string,
  required: boolean,
): FleetHttpsConfig | undefined {
  const certificateArn = shared.certificateArn?.trim() || undefined;
  const hostedZoneId = shared.hostedZoneId?.trim() || undefined;
  const domainName = shared.domainName?.trim().replace(/\.$/, '') || undefined;
  const configured = [certificateArn, hostedZoneId, domainName];

  if (configured.some(Boolean) && !configured.every(Boolean)) {
    throw new Error(
      'incomplete fleet HTTPS configuration: certificate ARN, Route 53 zone ID and domain name must be published together.',
    );
  }
  if (!certificateArn || !hostedZoneId || !domainName) {
    if (required) {
      throw new Error('fleet HTTPS configuration is required for this deployment env but is not published.');
    }
    return undefined;
  }
  return { certificateArn, hostedZoneId, domainName, hostname: `${version}.${domainName}` };
}

export interface FleetNames {
  asg: string;
  alb: string;
  cloudMapService: string;
  routerService: string;
  registrar: string;
  eventRule: string;
}

export function fleetNames(env: string, version: string): FleetNames {
  return {
    asg: `oxide-tee-${env}-${version}`,
    alb: `oxide-tee-${env}-${version}`,
    cloudMapService: `tee-${version}`,
    routerService: `oxide-tee-router-${env}-${version}`,
    registrar: `oxide-tee-registrar-${env}-${version}`,
    eventRule: `oxide-tee-${env}-${version}-registrar`,
  };
}

export interface FleetClients {
  ec2: EC2Client;
  asg: AutoScalingClient;
  elb: ElasticLoadBalancingV2Client;
  ecs: ECSClient;
  lambda: LambdaClient;
  events: EventBridgeClient;
  cloudMap: ServiceDiscoveryClient;
  cw: CloudWatchClient;
  wafv2: WAFV2Client;
  route53: Route53Client;
}

export function fleetClients(region = 'us-east-1'): FleetClients {
  const config = { region, credentials: cliCredentialProvider() };
  return {
    ec2: new EC2Client(config),
    asg: new AutoScalingClient(config),
    elb: new ElasticLoadBalancingV2Client(config),
    ecs: new ECSClient(config),
    lambda: new LambdaClient(config),
    events: new EventBridgeClient(config),
    cloudMap: new ServiceDiscoveryClient(config),
    cw: new CloudWatchClient(config),
    wafv2: new WAFV2Client(config),
    route53: new Route53Client(config),
  };
}

// ── Launch template ───────────────────────────────────────────────────────────

export interface HostBootParams {
  deploymentEnvName: string;
  version: string;
  region: string;
  eifBucket: string;
  eifS3Key: string;
  eifSha256: string;
  bundleS3Key: string;
  proxyImage: string;
  cloudMapServiceId: string;
  asgName: string;
  drainGraceSeconds: number;
  deregisterSettleSeconds: number;
}

/** User-data: write the boot config, then hand off to the boot bundle staged next to the EIF. The
 *  host toolchain is baked into the fleet AMI (infra/modules/tee-fleet/ami.tf), so boot-time
 *  dependencies are S3 + ECR only. */
export function hostUserData(p: HostBootParams): string {
  return `#!/bin/bash
set -euxo pipefail
cat > /etc/default/oxide-tee-fleet <<EOF
DEPLOYMENT_ENV_NAME=${p.deploymentEnvName}
VERSION=${p.version}
AWS_DEFAULT_REGION=${p.region}
EIF_S3_URI=s3://${p.eifBucket}/${p.eifS3Key}
EIF_SHA256=${p.eifSha256}
PROXY_IMAGE_URI=${p.proxyImage}
CLOUDMAP_SERVICE_ID=${p.cloudMapServiceId}
ASG_NAME=${p.asgName}
LAUNCH_HOOK_NAME=${LAUNCH_HOOK_NAME}
DRAIN_HOOK_NAME=${DRAIN_HOOK_NAME}
PROXY_HTTP_PORT=8080
DRAIN_GRACE_SECONDS=${p.drainGraceSeconds}
DEREGISTER_SETTLE_SECONDS=${p.deregisterSettleSeconds}
EOF
mkdir -p /tmp/oxide-boot-bundle
aws s3 cp s3://${p.eifBucket}/${p.bundleS3Key} /tmp/boot-bundle.tar.gz --no-progress
tar -xzf /tmp/boot-bundle.tar.gz -C /tmp/oxide-boot-bundle
bash /tmp/oxide-boot-bundle/fleet_boot.sh
`;
}

export async function ensureLaunchTemplate(
  c: FleetClients,
  name: string,
  opts: {
    amiId: string;
    instanceType: string;
    securityGroupId: string;
    instanceProfileArn: string;
    userData: string;
    deploymentEnvName: string;
    version: string;
  },
): Promise<string> {
  const data: RequestLaunchTemplateData = {
    ImageId: opts.amiId,
    InstanceType: opts.instanceType as RequestLaunchTemplateData['InstanceType'],
    IamInstanceProfile: { Arn: opts.instanceProfileArn },
    EnclaveOptions: { Enabled: true },
    EbsOptimized: true,
    Monitoring: { Enabled: true },
    MetadataOptions: { HttpTokens: 'required', HttpPutResponseHopLimit: 2, InstanceMetadataTags: 'enabled' },
    // No public address: the host is reachable only from the router and the registrar, both inside
    // the VPC. Its egress (EIF pull, ECR, SSM, package mirrors) goes through the NAT.
    NetworkInterfaces: [
      {
        DeviceIndex: 0,
        AssociatePublicIpAddress: false,
        Groups: [opts.securityGroupId],
        DeleteOnTermination: true,
      },
    ],
    BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 50, VolumeType: 'gp3', Encrypted: true } }],
    UserData: Buffer.from(opts.userData, 'utf8').toString('base64'),
    TagSpecifications: [
      {
        ResourceType: 'instance',
        Tags: [
          { Key: 'Name', Value: `${name}-host` },
          { Key: 'oxide:tier', Value: 'tee-host' },
          { Key: 'oxide:deployment-env', Value: opts.deploymentEnvName },
          { Key: 'oxide:version', Value: opts.version },
        ],
      },
    ],
  };

  const existing = await c.ec2
    .send(new DescribeLaunchTemplatesCommand({ LaunchTemplateNames: [name] }))
    .catch(() => undefined);
  const templateId = existing?.LaunchTemplates?.[0]?.LaunchTemplateId;
  if (!templateId) {
    const { LaunchTemplate } = await c.ec2.send(
      new CreateLaunchTemplateCommand({ LaunchTemplateName: name, LaunchTemplateData: data }),
    );
    return LaunchTemplate!.LaunchTemplateId!;
  }

  // A redeploy changes the boot config (new EIF key + sha, proxy image, sometimes AMI or instance
  // type), and every one of those reaches instances only through the launch template. Adopting the
  // existing one unchanged would leave the ASG launching the previous enclave — and since the deploy
  // also rewrites the version's expected PCR0, those replacements would fail registration and churn.
  // The ASG tracks $Latest, so adding a version when the config differs is enough.
  const { LaunchTemplateVersions } = await c.ec2.send(
    new DescribeLaunchTemplateVersionsCommand({ LaunchTemplateId: templateId, Versions: ['$Latest'] }),
  );
  const live = LaunchTemplateVersions?.[0]?.LaunchTemplateData;
  const changed =
    live?.UserData !== data.UserData || live?.ImageId !== data.ImageId || live?.InstanceType !== data.InstanceType;
  if (changed) {
    await c.ec2.send(
      new CreateLaunchTemplateVersionCommand({ LaunchTemplateId: templateId, LaunchTemplateData: data }),
    );
  }
  return templateId;
}

// ── Cloud Map service ─────────────────────────────────────────────────────────

export async function ensureCloudMapService(c: FleetClients, namespaceId: string, name: string): Promise<string> {
  const { Services } = await c.cloudMap.send(
    new ListServicesCommand({
      Filters: [{ Name: 'NAMESPACE_ID', Values: [namespaceId], Condition: 'EQ' }],
    }),
  );
  const found = Services?.find(s => s.Name === name);
  if (found?.Id) {
    return found.Id;
  }
  const { Service } = await c.cloudMap.send(
    new CreateCloudMapServiceCommand({
      Name: name,
      NamespaceId: namespaceId,
      Description: 'TEE fleet instances for one version. Registered by the registrar after L1+L2 registration.',
      // Custom (pushed) health: the registrar flips an instance HEALTHY only after L1+L2
      // registration. FailureThreshold is the API's only accepted value, stated explicitly.
      HealthCheckCustomConfig: { FailureThreshold: 1 },
    }),
  );
  return Service!.Id!;
}

// ── ALB + target group + listener ─────────────────────────────────────────────

export interface AlbHandles {
  albArn: string;
  albDns: string;
  albCanonicalHostedZoneId: string;
  targetGroupArn: string;
}

export async function ensureAlb(
  c: FleetClients,
  name: string,
  opts: {
    subnetIds: string[];
    albSecurityGroupId: string;
    routerPort: number;
    webAclArn: string;
    certificateArn?: string;
  },
): Promise<AlbHandles> {
  const existing = await c.elb.send(new DescribeLoadBalancersCommand({ Names: [name] })).catch(() => undefined);
  let alb = existing?.LoadBalancers?.[0];
  if (!alb) {
    const created = await c.elb.send(
      new CreateLoadBalancerCommand({
        Name: name,
        Type: 'application',
        Scheme: 'internet-facing',
        Subnets: opts.subnetIds,
        SecurityGroups: [opts.albSecurityGroupId],
      }),
    );
    alb = created.LoadBalancers![0];
  }
  // Idle timeout must exceed the router's 190s upstream cap, or long sealed calls die at the edge.
  await c.elb.send(
    new ModifyLoadBalancerAttributesCommand({
      LoadBalancerArn: alb.LoadBalancerArn,
      Attributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '240' }],
    }),
  );

  const vpcId = alb.VpcId ?? (await resolveVpcId(c, opts.subnetIds));
  const existingTg = await c.elb.send(new DescribeTargetGroupsCommand({ Names: [name] })).catch(() => undefined);
  let tgArn = existingTg?.TargetGroups?.[0]?.TargetGroupArn;
  if (!tgArn) {
    const { TargetGroups } = await c.elb.send(
      new CreateTargetGroupCommand({
        Name: name,
        Protocol: 'HTTP',
        Port: opts.routerPort,
        VpcId: vpcId,
        TargetType: 'ip',
        HealthCheckPath: '/health',
        HealthCheckIntervalSeconds: 15,
        HealthyThresholdCount: 2,
        UnhealthyThresholdCount: 3,
      }),
    );
    tgArn = TargetGroups![0].TargetGroupArn!;
  }
  // Draining router tasks must be allowed to finish in-flight sealed calls.
  await c.elb.send(
    new ModifyTargetGroupAttributesCommand({
      TargetGroupArn: tgArn,
      Attributes: [{ Key: 'deregistration_delay.timeout_seconds', Value: '200' }],
    }),
  );

  await ensureAlbListeners(c.elb, alb.LoadBalancerArn!, tgArn, opts.certificateArn);
  await ensureWebAclAssociation(c, alb.LoadBalancerArn!, opts.webAclArn);
  return {
    albArn: alb.LoadBalancerArn!,
    albDns: alb.DNSName!,
    albCanonicalHostedZoneId: alb.CanonicalHostedZoneId!,
    targetGroupArn: tgArn,
  };
}

/** Converge the reachable listeners without disabling an existing plaintext URL mid-deploy. */
export async function ensureAlbListeners(
  elb: ElasticLoadBalancingV2Client,
  albArn: string,
  targetGroupArn: string,
  certificateArn?: string,
): Promise<void> {
  const { Listeners = [] } = await elb
    .send(new DescribeListenersCommand({ LoadBalancerArn: albArn }))
    .catch(() => ({ Listeners: [] }));
  const http = Listeners.find(listener => listener.Port === 80);
  const https = Listeners.find(listener => listener.Port === 443);
  const forward: Action[] = [{ Type: 'forward', TargetGroupArn: targetGroupArn }];

  if (!http?.ListenerArn) {
    await elb.send(
      new CreateListenerCommand({
        LoadBalancerArn: albArn,
        Protocol: 'HTTP',
        Port: 80,
        DefaultActions: forward,
      }),
    );
  } else if (!certificateArn) {
    await elb.send(new ModifyListenerCommand({ ListenerArn: http.ListenerArn, DefaultActions: forward }));
  }

  if (certificateArn) {
    if (https?.ListenerArn) {
      await elb.send(
        new ModifyListenerCommand({
          ListenerArn: https.ListenerArn,
          Certificates: [{ CertificateArn: certificateArn }],
          SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06',
          DefaultActions: forward,
        }),
      );
    } else {
      await elb.send(
        new CreateListenerCommand({
          LoadBalancerArn: albArn,
          Protocol: 'HTTPS',
          Port: 443,
          Certificates: [{ CertificateArn: certificateArn }],
          SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-2021-06',
          DefaultActions: forward,
        }),
      );
    }
  } else if (https?.ListenerArn) {
    await elb.send(new DeleteListenerCommand({ ListenerArn: https.ListenerArn }));
  }
}

/** Refuse stale plaintext callers only after DNS and the HTTPS state URL have been published. */
export async function enforceAlbHttpsOnly(elb: ElasticLoadBalancingV2Client, albArn: string): Promise<void> {
  const { Listeners = [] } = await elb.send(new DescribeListenersCommand({ LoadBalancerArn: albArn }));
  const http = Listeners.find(listener => listener.Port === 80);
  if (!http?.ListenerArn) {
    throw new Error(`ALB ${albArn} has no HTTP listener to lock down.`);
  }
  await elb.send(new ModifyListenerCommand({ ListenerArn: http.ListenerArn, DefaultActions: [HTTPS_REQUIRED] }));
}

// Skip AssociateWebACL when the ALB already carries this Web ACL, so a re-converge doesn't churn. Right after
// CreateLoadBalancer, WAFv2 hasn't indexed the resource yet and GetWebACLForResource throws WAFNonexistentItemException
// during the propagation window; treat that as "no association" and fall through to associate.
async function ensureWebAclAssociation(c: FleetClients, albArn: string, webAclArn: string): Promise<void> {
  const current = await c.wafv2.send(new GetWebACLForResourceCommand({ ResourceArn: albArn })).catch(e => {
    if (e instanceof WAFNonexistentItemException) {
      return undefined;
    }
    throw e;
  });
  if (current?.WebACL?.ARN === webAclArn) {
    return;
  }
  await c.wafv2.send(new AssociateWebACLCommand({ ResourceArn: albArn, WebACLArn: webAclArn }));
}

async function resolveVpcId(c: FleetClients, subnetIds: string[]): Promise<string> {
  const { Subnets } = await c.ec2.send(new DescribeSubnetsCommand({ SubnetIds: [subnetIds[0]] }));
  return Subnets![0].VpcId!;
}

// ── Per-version DNS ────────────────────────────────────────────────────────────

export async function ensureFleetDnsRecord(
  c: FleetClients,
  opts: { hostedZoneId: string; hostname: string; alb: AlbHandles },
): Promise<void> {
  await c.route53.send(
    new ChangeResourceRecordSetsCommand({
      HostedZoneId: opts.hostedZoneId,
      ChangeBatch: {
        Changes: [
          {
            Action: 'UPSERT',
            ResourceRecordSet: {
              Name: opts.hostname,
              Type: 'A',
              AliasTarget: {
                DNSName: opts.alb.albDns,
                HostedZoneId: opts.alb.albCanonicalHostedZoneId,
                EvaluateTargetHealth: false,
              },
            },
          },
        ],
      },
    }),
  );
}

function canonicalDnsName(name: string): string {
  return name.toLowerCase().replace(/\.$/, '');
}

/** Delete the exact record Route 53 returns, making repeated teardown naturally idempotent. */
export async function deleteFleetDnsRecord(
  c: FleetClients,
  opts: { hostedZoneId: string; hostname: string },
): Promise<boolean> {
  const { ResourceRecordSets = [] } = await c.route53.send(
    new ListResourceRecordSetsCommand({
      HostedZoneId: opts.hostedZoneId,
      StartRecordName: opts.hostname,
      StartRecordType: 'A',
      MaxItems: 1,
    }),
  );
  const record = ResourceRecordSets[0];
  if (!record?.Name || record.Type !== 'A' || canonicalDnsName(record.Name) !== canonicalDnsName(opts.hostname)) {
    return false;
  }
  await c.route53.send(
    new ChangeResourceRecordSetsCommand({
      HostedZoneId: opts.hostedZoneId,
      ChangeBatch: { Changes: [{ Action: 'DELETE', ResourceRecordSet: record }] },
    }),
  );
  return true;
}

// ── Router ECS service ────────────────────────────────────────────────────────

export async function ensureRouterService(
  c: FleetClients,
  shared: FleetShared,
  opts: {
    deploymentEnvName: string;
    version: string;
    region: string;
    serviceName: string;
    image: string;
    desiredCount: number;
    targetGroupArn: string;
    routerPort: number;
  },
): Promise<void> {
  const { taskDefinition } = await c.ecs.send(
    new RegisterTaskDefinitionCommand({
      family: opts.serviceName,
      requiresCompatibilities: ['FARGATE'],
      networkMode: 'awsvpc',
      cpu: '1024',
      memory: '2048',
      executionRoleArn: shared.routerExecutionRoleArn,
      taskRoleArn: shared.routerTaskRoleArn,
      containerDefinitions: [
        {
          name: 'router',
          image: opts.image,
          essential: true,
          portMappings: [{ containerPort: opts.routerPort, protocol: 'tcp' }],
          environment: [
            { name: 'OXIDE_ROUTER_CLOUDMAP_NAMESPACE', value: shared.namespaceName },
            {
              name: 'OXIDE_ROUTER_CLOUDMAP_SERVICE',
              value: fleetNames(opts.deploymentEnvName, opts.version).cloudMapService,
            },
            // Standard OTel producer wiring: the private collector's OTLP endpoint plus the version
            // resource attribute. The collector stamps deployment.environment.name itself.
            { name: 'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', value: shared.otelCollectorEndpoint },
            { name: 'OTEL_RESOURCE_ATTRIBUTES', value: `service.version=${opts.version}` },
            // Bootstrap-created substrate (modules/tee-fleet); names by convention, like l1LockTable().
            { name: 'OXIDE_ROUTER_IP_BUDGET_TABLE', value: `oxide-tee-ip-budget-${opts.deploymentEnvName}` },
            {
              name: 'OXIDE_ROUTER_IP_BUDGET_MB_PARAM',
              value: `/oxide/${opts.deploymentEnvName}/shared/fleet/ip-budget-mb`,
            },
            { name: 'AWS_REGION', value: opts.region },
          ],
          logConfiguration: {
            logDriver: 'awslogs',
            options: {
              'awslogs-group': `/oxide/${opts.deploymentEnvName}/tee-router`,
              'awslogs-region': opts.region,
              'awslogs-stream-prefix': opts.version,
              'awslogs-create-group': 'true',
            },
          },
        },
      ],
    }),
  );

  const existing = await c.ecs.send(
    new DescribeServicesCommand({ cluster: shared.ecsCluster, services: [opts.serviceName] }),
  );
  const active = existing.services?.find(s => s.status === 'ACTIVE');
  if (active) {
    await c.ecs.send(
      new UpdateServiceCommand({
        cluster: shared.ecsCluster,
        service: opts.serviceName,
        taskDefinition: taskDefinition!.taskDefinitionArn,
        desiredCount: opts.desiredCount,
      }),
    );
    return;
  }
  await c.ecs.send(
    new CreateServiceCommand({
      cluster: shared.ecsCluster,
      serviceName: opts.serviceName,
      taskDefinition: taskDefinition!.taskDefinitionArn,
      desiredCount: opts.desiredCount,
      launchType: 'FARGATE',
      healthCheckGracePeriodSeconds: 60,
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: shared.subnetIds,
          securityGroups: [shared.routerSecurityGroupId],
          assignPublicIp: 'ENABLED',
        },
      },
      loadBalancers: [{ targetGroupArn: opts.targetGroupArn, containerName: 'router', containerPort: opts.routerPort }],
    }),
  );
}

// ── Registrar Lambda + EventBridge wiring ─────────────────────────────────────

export async function ensureRegistrarLambda(
  c: FleetClients,
  opts: {
    name: string;
    image: string;
    roleArn: string;
    deploymentEnvName: string;
    version: string;
    cloudMapServiceId: string;
    subnetIds: string[];
    securityGroupId: string;
    otelCollectorEndpoint: string;
    l1PriorityFeeGwei: string | undefined;
  },
): Promise<string> {
  // In-VPC so it can reach hosts on their private IPs; its own egress (L1 RPC, Aztec node, CRS) goes
  // through the NAT.
  const vpcConfig = { SubnetIds: opts.subnetIds, SecurityGroupIds: [opts.securityGroupId] };
  const environment = {
    Variables: {
      OXIDE_DEPLOYMENT_ENV: opts.deploymentEnvName,
      OXIDE_VERSION: opts.version,
      OXIDE_CLOUDMAP_SERVICE_ID: opts.cloudMapServiceId,
      // The private collector's OTLP endpoint, for the balance gauges.
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: opts.otelCollectorEndpoint,
      HOME: '/tmp',
      CRS_PATH: '/tmp/.bb-crs',
      ...(opts.l1PriorityFeeGwei ? { OXIDE_L1_PRIORITY_FEE_GWEI: opts.l1PriorityFeeGwei } : {}),
    },
  };
  const existing = await c.lambda.send(new GetFunctionCommand({ FunctionName: opts.name })).catch(() => undefined);
  if (existing?.Configuration?.FunctionArn) {
    // Skip no-op updates: re-running the step with the same image and wiring should cost nothing, and
    // every accepted update means another wait for Lambda to settle.
    const cfg = existing.Configuration;
    const codeCurrent = existing.Code?.ImageUri === opts.image;
    const liveVariables = cfg.Environment?.Variables ?? {};
    const wiringCurrent =
      sameSet(cfg.VpcConfig?.SubnetIds, opts.subnetIds) &&
      sameSet(cfg.VpcConfig?.SecurityGroupIds, [opts.securityGroupId]) &&
      sameSet(Object.keys(liveVariables), Object.keys(environment.Variables)) &&
      Object.entries(environment.Variables).every(([k, v]) => liveVariables[k] === v);
    if (codeCurrent && wiringCurrent) {
      return cfg.FunctionArn!;
    }
    if (!codeCurrent) {
      await c.lambda.send(new UpdateFunctionCodeCommand({ FunctionName: opts.name, ImageUri: opts.image }));
      await waitUntilFunctionUpdatedV2(
        { client: c.lambda, maxWaitTime: LAMBDA_SETTLE_SECONDS },
        {
          FunctionName: opts.name,
        },
      );
    }
    await c.lambda.send(
      new UpdateFunctionConfigurationCommand({
        FunctionName: opts.name,
        Environment: environment,
        VpcConfig: vpcConfig,
      }),
    );
    await waitUntilFunctionUpdatedV2(
      { client: c.lambda, maxWaitTime: LAMBDA_SETTLE_SECONDS },
      {
        FunctionName: opts.name,
      },
    );
    return cfg.FunctionArn!;
  }
  const created = await c.lambda.send(
    new CreateFunctionCommand({
      FunctionName: opts.name,
      PackageType: 'Image',
      Code: { ImageUri: opts.image },
      Role: opts.roleArn,
      // Proving the L2 consume runs bb.js WASM in-process; give it real memory. Registration can
      // outlive one invocation — the flow is resumable and EventBridge retries continue it. 3008 MB is the
      // Lambda memory quota on a new AWS account, so this must stay at or below that mark or the create fails.
      MemorySize: 3008,
      Timeout: 900,
      EphemeralStorage: { Size: 2048 },
      Environment: environment,
      VpcConfig: vpcConfig,
      Description: `Registers new ${opts.version} fleet enclaves on L1/L2, admits them to Cloud Map, releases the launch hook.`,
    }),
  );
  await waitUntilFunctionActiveV2(
    { client: c.lambda, maxWaitTime: LAMBDA_SETTLE_SECONDS },
    {
      FunctionName: opts.name,
    },
  );
  return created.FunctionArn!;
}

export async function ensureLifecycleRule(
  c: FleetClients,
  opts: { ruleName: string; asgName: string; lambdaArn: string; lambdaName: string },
): Promise<void> {
  const { RuleArn } = await c.events.send(
    new PutRuleCommand({
      Name: opts.ruleName,
      Description: `Launch lifecycle hook -> registrar for ${opts.asgName}`,
      EventPattern: JSON.stringify({
        source: ['aws.autoscaling'],
        'detail-type': ['EC2 Instance-launch Lifecycle Action'],
        detail: { AutoScalingGroupName: [opts.asgName] },
      }),
    }),
  );
  await c.events.send(
    new PutTargetsCommand({
      Rule: opts.ruleName,
      Targets: [
        {
          Id: 'registrar',
          Arn: opts.lambdaArn,
          // Registration is resumable; retries continue where a timed-out invocation stopped. The
          // launch hook's own timeout (ABANDON -> replace) is the final backstop.
          RetryPolicy: { MaximumRetryAttempts: 5, MaximumEventAgeInSeconds: 3600 },
        },
      ],
    }),
  );
  await c.lambda
    .send(
      new AddPermissionCommand({
        FunctionName: opts.lambdaName,
        StatementId: 'events-invoke',
        Action: 'lambda:InvokeFunction',
        Principal: 'events.amazonaws.com',
        SourceArn: RuleArn,
      }),
    )
    .catch(err => {
      if ((err as { name?: string }).name !== 'ResourceConflictException') {
        throw err;
      }
    });
}

// ── ASG ───────────────────────────────────────────────────────────────────────

export async function ensureAsg(
  c: FleetClients,
  opts: {
    asgName: string;
    launchTemplateId: string;
    subnetIds: string[];
    maxSize: number;
    deploymentEnvName: string;
    version: string;
  },
): Promise<void> {
  const { AutoScalingGroups } = await c.asg.send(
    new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [opts.asgName] }),
  );
  const tags = [
    { Key: 'Name', Value: `${opts.asgName}-host`, PropagateAtLaunch: true },
    { Key: 'oxide:tier', Value: 'tee-host', PropagateAtLaunch: true },
    { Key: 'oxide:deployment-env', Value: opts.deploymentEnvName, PropagateAtLaunch: true },
    { Key: 'oxide:version', Value: opts.version, PropagateAtLaunch: true },
  ];
  if (!AutoScalingGroups?.length) {
    // Born at 0 capacity: instances only come up after 04-register approves the PCR0 and raises the
    // minimum, so no enclave ever boots before its image is allow-listed.
    await c.asg.send(
      new CreateAutoScalingGroupCommand({
        AutoScalingGroupName: opts.asgName,
        LaunchTemplate: { LaunchTemplateId: opts.launchTemplateId, Version: '$Latest' },
        MinSize: 0,
        MaxSize: opts.maxSize,
        DesiredCapacity: 0,
        VPCZoneIdentifier: opts.subnetIds.join(','),
        HealthCheckType: 'EC2',
        HealthCheckGracePeriod: 600,
        Tags: tags,
        LifecycleHookSpecificationList: [
          {
            LifecycleHookName: LAUNCH_HOOK_NAME,
            LifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING',
            HeartbeatTimeout: 3600,
            DefaultResult: 'ABANDON',
          },
          {
            LifecycleHookName: DRAIN_HOOK_NAME,
            LifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING',
            HeartbeatTimeout: 900,
            DefaultResult: 'CONTINUE',
          },
        ],
      }),
    );
    await enableGroupMetrics(c, opts.asgName);
    return;
  }
  // Converge every launch-shaping setting, not just the template. Subnets in particular: hosts hold
  // no public address, so a group still pointing at public subnets launches instances with neither a
  // public IP nor a NAT route — no package install, no EIF, no proxy, and a registration that waits
  // on a host that can never boot. Existing instances are unaffected; only new launches move.
  await c.asg.send(
    new UpdateAutoScalingGroupCommand({
      AutoScalingGroupName: opts.asgName,
      LaunchTemplate: { LaunchTemplateId: opts.launchTemplateId, Version: '$Latest' },
      MaxSize: opts.maxSize,
      VPCZoneIdentifier: opts.subnetIds.join(','),
      HealthCheckType: 'EC2',
      HealthCheckGracePeriod: 600,
    }),
  );
  for (const hook of [
    { name: LAUNCH_HOOK_NAME, transition: 'autoscaling:EC2_INSTANCE_LAUNCHING', timeout: 3600, result: 'ABANDON' },
    { name: DRAIN_HOOK_NAME, transition: 'autoscaling:EC2_INSTANCE_TERMINATING', timeout: 900, result: 'CONTINUE' },
  ]) {
    await c.asg.send(
      new PutLifecycleHookCommand({
        AutoScalingGroupName: opts.asgName,
        LifecycleHookName: hook.name,
        LifecycleTransition: hook.transition,
        HeartbeatTimeout: hook.timeout,
        DefaultResult: hook.result,
      }),
    );
  }
  await enableGroupMetrics(c, opts.asgName);
}

/** Group metrics are off by default; the below-floor alarm reads GroupInServiceInstances. */
async function enableGroupMetrics(c: FleetClients, asgName: string): Promise<void> {
  await c.asg.send(
    new EnableMetricsCollectionCommand({
      AutoScalingGroupName: asgName,
      Granularity: '1Minute',
      Metrics: ['GroupInServiceInstances', 'GroupDesiredCapacity'],
    }),
  );
}

/**
 * Empty the fleet and wait for it to actually be empty, so the next capacity raise launches hosts on
 * the current launch template. An enclave's identity is bound to the image it booted, so a version
 * whose image changed can only converge by replacement — and every termination goes through the
 * drain hook, keeping departing enclaves resolvable for their grace window.
 *
 * Returns the number of hosts retired (0 = nothing to do, no wait performed).
 */
export async function drainFleetToZero(
  c: FleetClients,
  asgName: string,
  timeoutSeconds: number,
  log: (msg: string) => void,
): Promise<number> {
  const live = async (): Promise<string[]> => {
    const { AutoScalingGroups } = await c.asg.send(
      new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [asgName] }),
    );
    return (AutoScalingGroups?.[0]?.Instances ?? []).map(i => i.InstanceId!).filter(Boolean);
  };

  const initial = await live();
  if (initial.length === 0) {
    return 0;
  }
  log(`  retiring ${initial.length} host(s) before raising capacity: ${initial.join(' ')}`);
  await setFleetCapacity(c, asgName, 0, 0);

  const deadline = Date.now() + timeoutSeconds * 1000;
  let last = -1;
  while (Date.now() < deadline) {
    const remaining = await live();
    if (remaining.length === 0) {
      log(`  fleet ${asgName} drained.`);
      return initial.length;
    }
    if (remaining.length !== last) {
      log(`  draining: ${remaining.length} host(s) left`);
      last = remaining.length;
    }
    await new Promise(r => setTimeout(r, 15_000));
  }
  throw new Error(
    `fleet ${asgName} still has hosts after ${timeoutSeconds}s. Check the drain agents ` +
      '(journalctl -u oxide-tee-drain) — a stuck termination hook holds an instance until its timeout.',
  );
}

export async function setFleetCapacity(c: FleetClients, asgName: string, min: number, desired?: number): Promise<void> {
  await c.asg.send(
    new UpdateAutoScalingGroupCommand({
      AutoScalingGroupName: asgName,
      MinSize: min,
      ...(desired !== undefined ? { DesiredCapacity: desired } : {}),
    }),
  );
}

// ── CloudWatch alarms ─────────────────────────────────────────────────────────

/** Per-version alarm names, so create (01/04-register) and teardown agree. */
export function fleetAlarmNames(env: string, version: string) {
  const prefix = `oxide-tee-${env}-${version}`;
  return {
    registrarErrors: `${prefix}-registrar-errors`,
    belowFloor: `${prefix}-below-floor`,
    alb5xx: `${prefix}-alb-5xx`,
    feeJuiceLow: `${prefix}-fee-juice-low`,
    teeRoutable: `${prefix}-tee-routable`,
    teeRoutableCritical: `${prefix}-tee-routable-critical`,
    discoveryStale: `${prefix}-discovery-stale`,
  };
}

/** A version's service metrics in the `Oxide` namespace carry these dimensions (the awsemf base set;
 *  see infra/modules/otel-collector/config.yaml.tftpl). */
function serviceMetricDims(serviceName: string, env: string, version: string) {
  return [
    { Name: 'service.name', Value: serviceName },
    { Name: 'deployment.environment.name', Value: env },
    { Name: 'service.version', Value: version },
  ];
}

/** Cutover sweep for the retired router custom-metric alarms (`-unroutable`, `-stale-discovery`): the
 *  router exports OTel metrics now, their Oxide/TeeFleet source metrics are gone, and with
 *  `TreatMissingData: ignore` the deployed instances would freeze in their last state forever. Sweeps
 *  every version in the env, so versions still running the old router are cleaned too. */
async function deleteRetiredRouterAlarms(c: FleetClients, env: string): Promise<void> {
  const { MetricAlarms } = await c.cw.send(
    new DescribeAlarmsCommand({ AlarmNamePrefix: `oxide-tee-${env}-`, MaxRecords: 100 }),
  );
  const retired = (MetricAlarms ?? [])
    .map(alarm => alarm.AlarmName!)
    .filter(name => name.endsWith('-unroutable') || name.endsWith('-stale-discovery'));
  if (retired.length > 0) {
    await c.cw.send(new DeleteAlarmsCommand({ AlarmNames: retired }));
  }
}

/**
 * Version-scoped alarms on the registrar Lambda, the ALB, and the version's fee payer. PutMetricAlarm
 * is an upsert, so re-running converges.
 *
 * Missing-data policy: the fee-juice gauge's last reading stands until a registrar runs again — keep
 * the alarm's last state (`ignore`). Lambda Errors and ALB 5xx publish nothing when idle, so `ignore`
 * would freeze an ALARM forever after one burst — those recover via `notBreaching`.
 */
export async function ensureFleetAlarms(
  c: FleetClients,
  opts: {
    deploymentEnvName: string;
    version: string;
    registrarName: string;
    albArn: string;
    topicArn: string;
    feeJuiceLowThreshold: number;
    teeFailureCount: number;
    teeFailureWindowMinutes: number;
  },
): Promise<void> {
  await deleteRetiredRouterAlarms(c, opts.deploymentEnvName);

  const names = fleetAlarmNames(opts.deploymentEnvName, opts.version);
  const actions = { ActionsEnabled: true, AlarmActions: [opts.topicArn], OKActions: [opts.topicArn] };

  await c.cw.send(
    new PutMetricAlarmCommand({
      ...actions,
      AlarmName: names.registrarErrors,
      AlarmDescription:
        'Registrar Lambda failing; launching instances will be ABANDONed and replaced, churning identities and gas.',
      Namespace: 'AWS/Lambda',
      MetricName: 'Errors',
      Dimensions: [{ Name: 'FunctionName', Value: opts.registrarName }],
      Statistic: 'Sum',
      Period: 900,
      EvaluationPeriods: 1,
      Threshold: 2,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    }),
  );
  await c.cw.send(
    new PutMetricAlarmCommand({
      ...actions,
      AlarmName: names.alb5xx,
      AlarmDescription: 'Sustained 5xx at the fleet edge (router errors / tee-unreachable bursts).',
      Namespace: 'AWS/ApplicationELB',
      MetricName: 'HTTPCode_Target_5XX_Count',
      Dimensions: [{ Name: 'LoadBalancer', Value: opts.albArn.split(':loadbalancer/')[1] }],
      Statistic: 'Sum',
      Period: opts.teeFailureWindowMinutes * 60,
      EvaluationPeriods: 1,
      Threshold: opts.teeFailureCount,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
    }),
  );
  await c.cw.send(
    new PutMetricAlarmCommand({
      ...actions,
      AlarmName: names.discoveryStale,
      AlarmDescription:
        'A router task has not refreshed its Cloud Map view for 6+ poll intervals; it may route sealed calls at dead ' +
        'IPs. First response: read the router logs for discovery errors and check Cloud Map API health.',
      Namespace: 'Oxide',
      MetricName: 'oxide.tee_router.discovery.age',
      Dimensions: serviceMetricDims('oxide-tee-router', opts.deploymentEnvName, opts.version),
      Statistic: 'Maximum',
      Period: 60,
      EvaluationPeriods: 3,
      Threshold: 60,
      ComparisonOperator: 'GreaterThanThreshold',
      // Absent telemetry pages through the tee-routable alarm (breaching); notBreaching here avoids a second
      // page for the same outage and cannot freeze in ALARM the way the retired `ignore` alarms could.
      TreatMissingData: 'notBreaching',
    }),
  );
  await c.cw.send(
    new PutMetricAlarmCommand({
      ...actions,
      AlarmName: names.feeJuiceLow,
      AlarmDescription:
        "L2 fee payer (the version's operator account) fee juice below the funding threshold; L2 signer consumes will start failing.",
      Namespace: 'Oxide',
      MetricName: 'oxide.tee_registrar.fee_juice_balance',
      Dimensions: serviceMetricDims('oxide-tee-registrar', opts.deploymentEnvName, opts.version),
      Statistic: 'Minimum',
      Period: 300,
      EvaluationPeriods: 1,
      Threshold: opts.feeJuiceLowThreshold,
      ComparisonOperator: 'LessThanThreshold',
      TreatMissingData: 'ignore',
    }),
  );
}

/**
 * No routable enclave, as the routers themselves see it. Created by 04-register only after
 * waitForInService, so a first deploy does not page during the up-to-45-minute ramp.
 *
 * TreatMissingData breaching is deliberate: the router exports this gauge every minute even with zero
 * traffic, so a missing datapoint means the version's telemetry is gone (router down, exporter broken,
 * or collector unreachable) — this alarm doubles as the per-version missing-telemetry alert.
 *
 * Known and accepted: on a redeploy of an existing version the alarm already exists, and the deploy
 * drains the fleet to zero before bringing it back. The alarm can fire if that window exceeds its configured
 * duration. The retired `unroutable` alarm behaved the same way; treat it as expected during a long redeploy.
 */
export async function ensureTeeRoutableAlarm(
  c: FleetClients,
  opts: { deploymentEnvName: string; version: string; topicArn: string; teeUnavailableMinutes: number },
): Promise<void> {
  await c.cw.send(
    new PutMetricAlarmCommand({
      ActionsEnabled: true,
      AlarmActions: [opts.topicArn],
      OKActions: [opts.topicArn],
      AlarmName: fleetAlarmNames(opts.deploymentEnvName, opts.version).teeRoutable,
      AlarmDescription:
        'No healthy non-draining enclave in the fleet, or router telemetry is missing; round-robin requests fail ' +
        'no-tee-routable. Expected during a redeploy of this version. First response: check the ASG and the router ' +
        'service, then the OTel collector if the routers are healthy.',
      Namespace: 'Oxide',
      MetricName: 'oxide.tee_router.target.routable',
      Dimensions: serviceMetricDims('oxide-tee-router', opts.deploymentEnvName, opts.version),
      Statistic: 'Maximum',
      Period: 60,
      EvaluationPeriods: opts.teeUnavailableMinutes,
      DatapointsToAlarm: opts.teeUnavailableMinutes,
      Threshold: 1,
      ComparisonOperator: 'LessThanThreshold',
      TreatMissingData: 'breaching',
    }),
  );
  await c.cw.send(
    new PutCompositeAlarmCommand({
      ActionsEnabled: true,
      AlarmName: fleetAlarmNames(opts.deploymentEnvName, opts.version).teeRoutableCritical,
      AlarmDescription: `No healthy non-draining enclave has been available for ${opts.teeUnavailableMinutes} minutes while the telemetry collector remains healthy.`,
      AlarmRule:
        `ALARM("${fleetAlarmNames(opts.deploymentEnvName, opts.version).teeRoutable}") AND ` +
        `OK("oxide-otel-collector-heartbeat-${opts.deploymentEnvName}")`,
    }),
  );
}

/** Created by 04-register once it raises the floor, so an as-yet-unraised fleet (01 leaves it at 0)
 *  doesn't page. 90m tolerance: longer than one full registration cycle including the launch hook
 *  timeout, so a drain/re-up or one slow registration doesn't fire — only sustained failure to hold
 *  the floor does. */
export async function ensureFleetFloorAlarm(
  c: FleetClients,
  opts: { deploymentEnvName: string; version: string; asgName: string; minCapacity: number; topicArn: string },
): Promise<void> {
  await c.cw.send(
    new PutMetricAlarmCommand({
      ActionsEnabled: true,
      AlarmActions: [opts.topicArn],
      OKActions: [opts.topicArn],
      AlarmName: fleetAlarmNames(opts.deploymentEnvName, opts.version).belowFloor,
      AlarmDescription:
        'Fleet below its capacity floor for 90m — registrations are failing faster than replacements land.',
      Namespace: 'AWS/AutoScaling',
      MetricName: 'GroupInServiceInstances',
      Dimensions: [{ Name: 'AutoScalingGroupName', Value: opts.asgName }],
      Statistic: 'Minimum',
      Period: 300,
      EvaluationPeriods: 18,
      Threshold: opts.minCapacity,
      ComparisonOperator: 'LessThanThreshold',
      TreatMissingData: 'ignore',
    }),
  );
}

// ── Teardown ──────────────────────────────────────────────────────────────────

/** Delete every per-version fleet resource. Reverse dependency order; each step tolerates the
 *  resource already being gone so a half-torn-down version converges. Task definitions and log
 *  groups are left behind (both are inert and free-to-cheap). */
export async function deleteFleet(
  c: FleetClients,
  env: string,
  version: string,
  shared: FleetShared,
  dns: { hostedZoneId: string; hostname: string } | undefined,
  log: (msg: string) => void,
): Promise<void> {
  const names = fleetNames(env, version);

  // First, so nothing fires mid-teardown. DeleteAlarms silently ignores names that don't exist.
  await c.cw.send(new DeleteAlarmsCommand({ AlarmNames: Object.values(fleetAlarmNames(env, version)) }));
  log(`  deleted alarms (oxide-tee-${env}-${version}-*)`);

  await c.events.send(new RemoveTargetsCommand({ Rule: names.eventRule, Ids: ['registrar'] })).catch(swallowMissing);
  await c.events.send(new DeleteRuleCommand({ Name: names.eventRule })).catch(swallowMissing);
  await c.lambda.send(new DeleteFunctionCommand({ FunctionName: names.registrar })).catch(swallowMissing);
  log(`  deleted registrar lambda + rule (${names.registrar})`);

  // ForceDelete skips the lifecycle hooks — a teardown must not wait on drain agents.
  await c.asg
    .send(new DeleteAutoScalingGroupCommand({ AutoScalingGroupName: names.asg, ForceDelete: true }))
    .catch(swallowMissing);
  for (let i = 0; i < 60; i++) {
    const { AutoScalingGroups } = await c.asg.send(
      new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [names.asg] }),
    );
    if (!AutoScalingGroups?.length) {
      break;
    }
    await new Promise(r => setTimeout(r, 10_000));
  }
  await c.ec2.send(new DeleteLaunchTemplateCommand({ LaunchTemplateName: names.asg })).catch(swallowMissing);
  log(`  deleted ASG + launch template (${names.asg})`);

  const services = await c.ecs.send(
    new DescribeServicesCommand({ cluster: shared.ecsCluster, services: [names.routerService] }),
  );
  if (services.services?.some(s => s.status === 'ACTIVE')) {
    await c.ecs.send(
      new DeleteServiceCommand({ cluster: shared.ecsCluster, service: names.routerService, force: true }),
    );
  }
  log(`  deleted router service (${names.routerService})`);

  if (dns) {
    const deleted = await deleteFleetDnsRecord(c, dns);
    log(`  DNS record ${dns.hostname}: ${deleted ? 'deleted' : 'already absent'}`);
  }

  const albs = await c.elb.send(new DescribeLoadBalancersCommand({ Names: [names.alb] })).catch(() => undefined);
  const albArn = albs?.LoadBalancers?.[0]?.LoadBalancerArn;
  if (albArn) {
    await c.elb.send(new DeleteLoadBalancerCommand({ LoadBalancerArn: albArn }));
  }
  const tgs = await c.elb.send(new DescribeTargetGroupsCommand({ Names: [names.alb] })).catch(() => undefined);
  const tgArn = tgs?.TargetGroups?.[0]?.TargetGroupArn;
  if (tgArn) {
    // The ALB delete detaches the TG asynchronously; brief retry instead of a waiter.
    for (let i = 0; i < 12; i++) {
      try {
        await c.elb.send(new DeleteTargetGroupCommand({ TargetGroupArn: tgArn }));
        break;
      } catch {
        await new Promise(r => setTimeout(r, 5000));
      }
    }
  }
  log(`  deleted ALB + target group (${names.alb})`);

  const { Services } = await c.cloudMap.send(
    new ListServicesCommand({ Filters: [{ Name: 'NAMESPACE_ID', Values: [shared.namespaceId], Condition: 'EQ' }] }),
  );
  const cmService = Services?.find(s => s.Name === names.cloudMapService);
  if (cmService?.Id) {
    await removeAllInstances(c.cloudMap, cmService.Id);
    await c.cloudMap.send(new DeleteCloudMapServiceCommand({ Id: cmService.Id }));
  }
  log(`  deleted Cloud Map service (${names.cloudMapService})`);
}

function swallowMissing(err: unknown): void {
  const name = (err as { name?: string }).name ?? '';
  if (!/NotFound|ResourceNotFound|NoSuchEntity|ValidationError/.test(name)) {
    throw err;
  }
}

/** Wait until at least `count` hosts are InService in the ASG (registrations complete). */
export async function waitForInService(
  c: FleetClients,
  asgName: string,
  count: number,
  timeoutSeconds: number,
  log: (msg: string) => void,
): Promise<void> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let last = '';
  while (Date.now() < deadline) {
    const { AutoScalingGroups } = await c.asg.send(
      new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [asgName] }),
    );
    const instances = AutoScalingGroups?.[0]?.Instances ?? [];
    const inService = instances.filter(i => i.LifecycleState === 'InService').length;
    const pending = instances.filter(i => i.LifecycleState?.startsWith('Pending')).length;
    const line = `  fleet ${asgName}: ${inService}/${count} InService (${pending} registering)`;
    if (line !== last) {
      log(line);
      last = line;
    }
    if (inService >= count) {
      return;
    }
    await new Promise(r => setTimeout(r, 15_000));
  }
  throw new Error(
    `fleet ${asgName}: fewer than ${count} instances reached InService within ${timeoutSeconds}s. ` +
      'Check the registrar lambda logs (/aws/lambda/...) — a failed registration ABANDONs the instance.',
  );
}
