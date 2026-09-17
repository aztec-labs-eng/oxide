import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  type AdoptIds,
  CORE_ADDRESSES,
  type VersionInfraTarget,
  type VersionInfraVars,
  adoptVersionInfra,
  applyVersionInfra,
  backendConfig,
  destroyVersionInfra,
  fleetOwnership,
  fleetRecord,
  importPairs,
  parseVersionInfraOutputs,
  varArgs,
  versionStateKey,
} from './version_infra.js';

const TARGET: VersionInfraTarget = {
  deploymentEnv: 'staging',
  version: 'v8',
  accountId: '469938015483',
  region: 'us-east-1',
};

const VARS: VersionInfraVars = {
  deploymentEnv: 'staging',
  accountId: '469938015483',
  version: 'v8',
  instanceType: 'c5.xlarge',
  maxSize: 4,
  routerCount: 1,
  drainGraceSeconds: 30,
  deregisterSettleSeconds: 0,
  feeJuiceLowThreshold: 10,
  httpsRequired: true,
  eifS3Key: 'versions/v8/tag/oxide-tee.eif',
  eifSha256: 'c'.repeat(64),
  bundleS3Key: 'versions/v8/tag/boot-bundle.tar.gz',
  proxyImage: '469938015483.dkr.ecr.us-east-1.amazonaws.com/oxide-tee-proxy:tag',
  routerImage: '469938015483.dkr.ecr.us-east-1.amazonaws.com/oxide-tee-router:tag',
  registrarImage: '469938015483.dkr.ecr.us-east-1.amazonaws.com/oxide-tee-registrar:tag',
};

const OUTPUT_JSON = JSON.stringify({
  ['enclave_url']: { sensitive: false, type: 'string', value: 'https://v8.staging.oxide.zk.money/rpc' },
  fleet: {
    sensitive: false,
    type: ['object', {}],
    value: {
      asgName: 'oxide-tee-staging-v8',
      launchTemplateId: 'lt-00dfc31bf6c816dc4',
      albArn: 'arn:aws:elasticloadbalancing:us-east-1:469938015483:loadbalancer/app/oxide-tee-staging-v8/eee1',
      albDns: 'oxide-tee-staging-v8-750540055.us-east-1.elb.amazonaws.com',
      targetGroupArn: 'arn:aws:elasticloadbalancing:us-east-1:469938015483:targetgroup/oxide-tee-staging-v8/f283',
      cloudMapServiceId: 'srv-vvlznk6427cxfvsw',
      routerServiceName: 'oxide-tee-router-staging-v8',
      registrarLambdaName: 'oxide-tee-registrar-staging-v8',
      eventRuleName: 'oxide-tee-staging-v8-registrar',
      eifS3Key: VARS.eifS3Key,
      eifSha256: VARS.eifSha256,
      bundleS3Key: VARS.bundleS3Key,
      proxyImage: VARS.proxyImage,
      routerImage: VARS.routerImage,
      registrarImage: VARS.registrarImage,
      dnsHostname: 'v8.staging.oxide.zk.money',
      dnsHostedZoneId: 'Z007390119VPE18GU1V1S',
    },
  },
});

describe('version infra addressing', () => {
  test('one state key per (env, version) in the account state bucket', () => {
    expect(versionStateKey('staging', 'v8')).toBe('oxide-infra/staging/versions/v8/terraform.tfstate');
    expect(backendConfig(TARGET)).toEqual([
      '-backend-config=bucket=oxide-infra-tfstate-469938015483',
      '-backend-config=key=oxide-infra/staging/versions/v8/terraform.tfstate',
      '-backend-config=region=us-east-1',
    ]);
  });

  test('every variable is passed as a -var pair and the fee override only when set', () => {
    const args = varArgs(VARS);
    expect(args).toContain('deployment_env=staging');
    expect(args).toContain('version_name=v8');
    expect(args).toContain('max_size=4');
    expect(args).toContain('https_required=true');
    expect(args).toContain(`eif_sha256=${'c'.repeat(64)}`);
    expect(args).toContain('account_id=469938015483');
    expect(args.filter(a => a === '-var')).toHaveLength(16);
    expect(args.some(a => a.startsWith('l1_priority_fee_gwei='))).toBe(false);
    expect(varArgs({ ...VARS, l1PriorityFeeGwei: '2' })).toContain('l1_priority_fee_gwei=2');
  });

  test('parses the fleet record and the enclave url from terraform output -json', () => {
    const parsed = parseVersionInfraOutputs(OUTPUT_JSON);
    expect(parsed.enclaveUrl).toBe('https://v8.staging.oxide.zk.money/rpc');
    expect(parsed.fleet.asgName).toBe('oxide-tee-staging-v8');
    expect(parsed.fleet.dnsHostname).toBe('v8.staging.oxide.zk.money');
    expect(parsed.fleet.proxyImage).toBe(VARS.proxyImage);
  });

  test('the SSM record keeps the handles and the tag and drops the artifact inputs', () => {
    const record = fleetRecord(parseVersionInfraOutputs(OUTPUT_JSON).fleet, 'v8-tag');
    expect(record.tag).toBe('v8-tag');
    expect(record.dnsHostname).toBe('v8.staging.oxide.zk.money');
    expect(record).not.toHaveProperty('proxyImage');
    expect(Object.keys(record)).toHaveLength(14);
  });

  test('refuses an output document that lacks a fleet field', () => {
    const broken = JSON.parse(OUTPUT_JSON) as { fleet: { value: Record<string, unknown> } };
    delete broken.fleet.value.targetGroupArn;
    expect(() => parseVersionInfraOutputs(JSON.stringify(broken))).toThrow(/targetGroupArn/);
  });

  test('ownership follows the state and what exists outside it', () => {
    expect(fleetOwnership([], false)).toBe('fresh');
    expect(fleetOwnership([], true)).toBe('unadopted');
    expect(fleetOwnership(CORE_ADDRESSES, true)).toBe('terraform');
    expect(fleetOwnership([...CORE_ADDRESSES, 'aws_lb_listener.https[0]'], false)).toBe('terraform');
    expect(fleetOwnership(CORE_ADDRESSES.slice(0, 5), true)).toBe('partial');
  });

  test('import pairs name every managed resource and skip the HTTPS ones when there is no certificate', () => {
    const ids: AdoptIds = {
      cloudMapServiceId: 'srv-1',
      launchTemplateId: 'lt-1',
      albArn: 'arn:alb',
      webAclArn: 'arn:acl',
      targetGroupArn: 'arn:tg',
      httpListenerArn: 'arn:l80',
      httpsListenerArn: 'arn:l443',
      dnsHostedZoneId: 'Z1',
      dnsHostname: 'v8.example.test',
      taskDefinitionArn: 'arn:td',
      ecsClusterName: 'cluster',
      routerServiceName: 'router',
      registrarLambdaName: 'registrar',
      eventRuleName: 'rule',
      asgName: 'asg',
    };
    const pairs = importPairs(ids, TARGET);
    expect(pairs).toContainEqual(['aws_wafv2_web_acl_association.fleet', 'arn:acl,arn:alb']);
    expect(pairs).toContainEqual(['aws_lb_listener.https[0]', 'arn:l443']);
    expect(pairs).toContainEqual(['aws_route53_record.fleet[0]', 'Z1_v8.example.test_A']);
    expect(pairs).toContainEqual(['aws_ecs_service.router', 'cluster/router']);
    expect(pairs).toContainEqual(['aws_lambda_permission.registrar_events', 'registrar/events-invoke']);
    expect(pairs).toContainEqual(['aws_autoscaling_lifecycle_hook.launch', 'asg/oxide-registrar']);
    expect(pairs).toContainEqual(['aws_cloudwatch_metric_alarm.alb_5xx', 'oxide-tee-staging-v8-alb-5xx']);
    expect(pairs).toHaveLength(21);

    const plain = importPairs({ ...ids, httpsListenerArn: undefined, dnsHostname: undefined }, TARGET);
    expect(plain.map(([address]) => address)).not.toContain('aws_lb_listener.https[0]');
    expect(plain.map(([address]) => address)).not.toContain('aws_route53_record.fleet[0]');
    expect(plain).toHaveLength(19);
  });
});

describe('version infra terraform runs', () => {
  let dir: string;
  let logFile: string;
  const originalPath = process.env.PATH;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'version-infra-'));
    logFile = path.join(dir, 'calls.log');
    const fake = path.join(dir, 'terraform');
    writeFileSync(
      fake,
      `#!/bin/bash
printf '%s\\n' "TF_DATA_DIR=$TF_DATA_DIR $*" >> "${logFile}"
sub="$2"
if [ "$sub" = "state" ]; then if [ -z "$FAKE_TF_STATE" ]; then echo "No state file was found!" >&2; exit 1; fi; printf '%s' "$FAKE_TF_STATE"; exit 0; fi
if [ "$sub" = "output" ]; then cat "${dir}/output.json"; exit 0; fi
if [ "$sub" = "plan" ]; then echo "Plan: 0 to add, 0 to change, 0 to destroy."; exit "\${FAKE_TF_PLAN_EXIT:-0}"; fi
exit 0
`,
    );
    chmodSync(fake, 0o755);
    writeFileSync(path.join(dir, 'output.json'), OUTPUT_JSON);
    process.env.PATH = `${dir}:${originalPath}`;
    process.env.FAKE_TF_STATE = `${CORE_ADDRESSES.join('\n')}\n`;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    delete process.env.FAKE_TF_STATE;
    delete process.env.FAKE_TF_PLAN_EXIT;
    rmSync(dir, { recursive: true, force: true });
  });

  const calls = (): string[] => readFileSync(logFile, 'utf8').split('\n').filter(Boolean);

  test('apply inits the version backend, applies the variables and returns the outputs', () => {
    const result = applyVersionInfra(TARGET, VARS, { liveElsewhere: true, log: () => {} });
    const lines = calls();
    expect(lines[0]).toMatch(/^TF_DATA_DIR=\S+\/\.terraform\.staging-v8 -chdir=\S+\/infra\/version init /);
    expect(lines[0]).toContain('-backend-config=key=oxide-infra/staging/versions/v8/terraform.tfstate');
    expect(lines.some(l => / apply -input=false -auto-approve .*-var deployment_env=staging/.test(l))).toBe(true);
    expect(lines.at(-1)).toMatch(/ output -json$/);
    expect(result.enclaveUrl).toBe('https://v8.staging.oxide.zk.money/rpc');
    expect(result.fleet.asgName).toBe('oxide-tee-staging-v8');
  });

  test('apply refuses a fleet that exists outside the state and a state that holds only part of one', () => {
    process.env.FAKE_TF_STATE = '';
    expect(() => applyVersionInfra(TARGET, VARS, { liveElsewhere: true, log: () => {} })).toThrow(/adopt-fleet/);
    process.env.FAKE_TF_STATE = 'aws_lb.fleet\n';
    expect(() => applyVersionInfra(TARGET, VARS, { liveElsewhere: false, log: () => {} })).toThrow(/part of the fleet/);
    expect(calls().some(l => / apply /.test(l))).toBe(false);
  });

  test('apply creates a fresh version when neither a record nor a state exists', () => {
    process.env.FAKE_TF_STATE = '';
    applyVersionInfra(TARGET, VARS, { liveElsewhere: false, log: () => {} });
    expect(calls().some(l => / apply /.test(l))).toBe(true);
  });

  test('destroy reads the artifact inputs back from the state and passes the sizing', () => {
    const destroyed = destroyVersionInfra(
      TARGET,
      {
        instanceType: 'c5.xlarge',
        maxSize: 4,
        routerCount: 1,
        drainGraceSeconds: 30,
        deregisterSettleSeconds: 0,
        feeJuiceLowThreshold: 10,
        httpsRequired: true,
      },
      { liveElsewhere: true, log: () => {} },
    );
    expect(destroyed).toBe(true);
    const destroy = calls().find(l => / destroy /.test(l));
    expect(destroy).toContain('-auto-approve');
    expect(destroy).toContain(`-var eif_sha256=${'c'.repeat(64)}`);
    expect(destroy).toContain(`-var proxy_image=${VARS.proxyImage}`);
    expect(destroy).toContain('-var max_size=4');
  });

  test('destroy refuses a live fleet outside the state and skips a version with nothing live', () => {
    process.env.FAKE_TF_STATE = '';
    const sizing = {
      instanceType: 'c5.xlarge',
      maxSize: 4,
      routerCount: 1,
      drainGraceSeconds: 30,
      deregisterSettleSeconds: 0,
      feeJuiceLowThreshold: 10,
      httpsRequired: true,
    };
    expect(() => destroyVersionInfra(TARGET, sizing, { liveElsewhere: true, log: () => {} })).toThrow(/adopt-fleet/);
    expect(destroyVersionInfra(TARGET, sizing, { liveElsewhere: false, log: () => {} })).toBe(false);
    expect(calls().some(l => / destroy /.test(l))).toBe(false);
  });

  test('adopt imports only the resources the state lacks, then plans with a detailed exit code', () => {
    process.env.FAKE_TF_PLAN_EXIT = '2';
    process.env.FAKE_TF_STATE = 'aws_lb.fleet\naws_autoscaling_group.fleet\n';
    const ids: AdoptIds = {
      cloudMapServiceId: 'srv-1',
      launchTemplateId: 'lt-1',
      albArn: 'arn:alb',
      webAclArn: 'arn:acl',
      targetGroupArn: 'arn:tg',
      httpListenerArn: 'arn:l80',
      taskDefinitionArn: 'arn:td',
      ecsClusterName: 'cluster',
      routerServiceName: 'router',
      registrarLambdaName: 'registrar',
      eventRuleName: 'rule',
      asgName: 'oxide-tee-staging-v8',
    };
    const result = adoptVersionInfra(TARGET, VARS, ids, { log: () => {} });
    const lines = calls();
    const imports = lines.filter(l => / import /.test(l));
    expect(imports).toHaveLength(17);
    expect(imports.some(l => l.includes(' aws_lb.fleet '))).toBe(false);
    expect(imports.some(l => l.includes(' aws_autoscaling_group.fleet '))).toBe(false);
    expect(imports.some(l => l.endsWith(' aws_lb_target_group.fleet arn:tg'))).toBe(true);
    expect(lines.at(-1)).toMatch(/ plan -input=false -detailed-exitcode -var /);
    expect(result.changes).toBe(true);
  });

  test('adopt in scratch mode runs in a throwaway copy of the root without the S3 backend', () => {
    process.env.FAKE_TF_STATE = '';
    const ids: AdoptIds = {
      cloudMapServiceId: 'srv-1',
      launchTemplateId: 'lt-1',
      albArn: 'arn:alb',
      webAclArn: 'arn:acl',
      targetGroupArn: 'arn:tg',
      httpListenerArn: 'arn:l80',
      taskDefinitionArn: 'arn:td',
      ecsClusterName: 'cluster',
      routerServiceName: 'router',
      registrarLambdaName: 'registrar',
      eventRuleName: 'rule',
      asgName: 'oxide-tee-staging-v8',
    };
    adoptVersionInfra(TARGET, VARS, ids, { log: () => {}, scratch: true });
    const lines = calls();
    const root = /-chdir=(\S+) init /.exec(lines[0])?.[1];
    expect(root).toBeDefined();
    expect(root).not.toMatch(/\/infra\/version$/);
    expect(lines[0]).not.toContain('-backend-config');
    expect(lines[0]).toMatch(/ init -input=false -reconfigure$/);
    expect(readdirSync(root!)).toEqual(expect.arrayContaining(['main.tf', 'variables.tf', 'host_user_data.sh.tftpl']));
    expect(readdirSync(root!)).not.toContain('backend.s3.tf');
    expect(lines.filter(l => / import /.test(l))).toHaveLength(19);
    rmSync(root!, { recursive: true, force: true });
  });
});
