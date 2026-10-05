import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client } from '@aztec/ethereum/client';

import { routableInstanceCount } from '@oxide/deploy-lib/cloudmap.js';
import { expectL1Success } from '@oxide/deploy-lib/l1_tx.js';
import { OxidePortalAbi } from '@oxide/l1-contracts';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';

import {
  DescribeAutoScalingGroupsCommand,
  DescribeInstanceRefreshesCommand,
  StartInstanceRefreshCommand,
} from '@aws-sdk/client-auto-scaling';
import { DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import { DescribeLaunchTemplateVersionsCommand } from '@aws-sdk/client-ec2';
import type { Hex } from 'viem';

import {
  ensureFleetFloorAlarm,
  ensureTeeRoutableAlarm,
  fleetAlarmNames,
  fleetClients,
  fleetNames,
  setFleetCapacity,
  waitForInService,
} from '../../fleet/fleet_infra.js';
import type { addArtifactResources } from './artifacts.js';
import type { DesiredContext } from './context.js';
import { observeContract } from './l1_resources.js';
import { applyCreate2Contract } from './l1_tuple.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';
import { predictTeeRegistry } from './tee_registry.js';

export async function addFleetActions(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  options: {
    artifacts: Awaited<ReturnType<typeof addArtifactResources>>;
    infrastructureId: string;
    l1PortalId: string;
    dependencies: string[];
  },
) {
  const { spec } = context;
  const artifact = (await options.artifacts.versions.get(label.version)!.read()).enclave;
  const signer = await context.signer(spec.l1.deployer);
  const key = await context.secret(spec.l1.deployer.key);
  const client = createExtendedL1Client(
    [context.rpc.value()],
    key.value() as Hex,
    createEthereumChain([context.rpc.value()], Number(spec.l1.chainId)).chainInfo,
  );
  const portal = new OxidePortalContract(client, label.predicted.addresses.portal);
  const prefix = `labels/${label.version}/actions`;
  const codeExists = async () => {
    const code = await context.client.getCode({ address: label.predicted.addresses.portal });
    return Boolean(code && code !== '0x');
  };
  const readOwner = async () =>
    (
      await context.client.readContract({
        address: label.predicted.addresses.portal,
        abi: OxidePortalAbi,
        functionName: 'owner',
      })
    ).toLowerCase();
  const pcrHash = artifact ? hashPcr0(Buffer.from(artifact.pcr0, 'hex')) : undefined;
  const zero = `0x${'0'.repeat(40)}`;
  const teeRegistry = artifact ? predictTeeRegistry(spec, label.config.rollupVersion, artifact.pcr0) : undefined;
  const teeRegistryDeploy = resources.add({
    declaration: {
      id: `labels/${label.version}/l1/tee-registry`,
      kind: 'l1-contract',
      phase: 'approve-pcr0',
      operation: 'converge',
      dependencies: [options.artifacts.versions.get(label.version)!.ids[0]],
      inputs: {
        address: teeRegistry?.address.toLowerCase() ?? null,
        immutables: teeRegistry?.immutables ?? null,
        signer: signer.identity,
      },
    },
    observe: async () =>
      teeRegistry
        ? await observeContract(context.client, teeRegistry.address, teeRegistry.immutables)
        : {
            state: null,
            complete: false,
            blocked: 'Build the enclave artifact before deploying the TeeRegistry.',
            delta: { pcr0: null },
          },
    apply: async () => {
      if (!teeRegistry) {
        throw new Error('No reviewed enclave measurement.');
      }
      await applyCreate2Contract(
        { publicClient: context.client, walletClient: signer.wallet, account: signer.account.address },
        { name: 'TeeRegistry', ...teeRegistry },
      );
    },
  });
  const approve = resources.add({
    declaration: {
      id: `${prefix}/approve-pcr0`,
      kind: 'l1-binding',
      phase: 'approve-pcr0',
      operation: 'converge',
      dependencies: [options.infrastructureId, ...options.dependencies].sort(),
      inputs: {
        portal: label.predicted.addresses.portal,
        artifactResource: options.artifacts.versions.get(label.version)!.ids[0],
        signer: signer.identity,
      },
    },
    observe: async () => {
      const exists = await codeExists();
      const approved = exists && pcrHash ? await portal.isPcr0Approved(pcrHash) : false;
      const owner = exists ? await readOwner() : spec.l1.deployer.address;
      return {
        state: approved,
        complete: approved,
        applyGuard: artifact?.pcr0 ?? null,
        ...(!artifact
          ? { blocked: 'Build the enclave artifact before reviewing PCR0 approval.' }
          : !approved && owner !== spec.l1.deployer.address
            ? {
                blocked: `Portal ${label.predicted.addresses.portal} cannot approve this PCR0 because its owner is ${owner}. Use a new label.`,
              }
            : {}),
        delta: { portal: label.predicted.addresses.portal, pcr0: artifact?.pcr0 ?? null },
      };
    },
    apply: async () => {
      if (!pcrHash) {
        throw new Error('No reviewed enclave measurement.');
      }
      await expectL1Success('approveTeePcr0', portal.approveTeePcr0(pcrHash, { waitForReceipt: true }));
    },
  });
  const renounce = resources.add({
    declaration: {
      id: `${prefix}/renounce-portal`,
      kind: 'l1-binding',
      phase: 'approve-pcr0',
      operation: 'converge',
      dependencies: [approve],
      inputs: { portal: label.predicted.addresses.portal, owner: zero, signer: signer.identity },
    },
    observe: async () => {
      const owner = (await codeExists()) ? await readOwner() : null;
      return {
        state: owner,
        complete: owner === zero,
        recoveryStates: [spec.l1.deployer.address],
        recoveryAfter: [options.l1PortalId],
        ...(owner && owner !== zero && owner !== spec.l1.deployer.address
          ? { blocked: `The portal owner is ${owner}.` }
          : {}),
        delta: { irreversiblyRenounce: label.predicted.addresses.portal },
      };
    },
    apply: async () => {
      await expectL1Success('renounceOwnership', portal.renounceOwnership({ waitForReceipt: true }));
    },
  });
  const registrar = await context.signer(label.config.registrar);
  const gas = resources.add({
    declaration: {
      id: `${prefix}/registrar-gas`,
      kind: 'external',
      phase: 'approve-pcr0',
      operation: 'read',
      dependencies: [],
      inputs: registrar.identity,
    },
    observe: async () => {
      const balance = await context.client.getBalance({ address: registrar.account.address });
      return {
        state: registrar.account.address.toLowerCase(),
        complete: balance > 0n,
        ...(balance === 0n ? { blocked: 'The registrar needs ETH before hosts can register.' } : {}),
        delta: { address: registrar.account.address, balance: String(balance) },
      };
    },
  });
  const clients = fleetClients(spec.aws.region, context.credentials);
  const names = fleetNames(spec.environment, label.version);
  const min = label.config.fleet.minCapacity;
  const live = async () =>
    (await clients.asg.send(new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [names.asg] })))
      .AutoScalingGroups?.[0];
  const template = async (group: Awaited<ReturnType<typeof live>>) => {
    if (!group) {
      return null;
    }
    const id = group.LaunchTemplate?.LaunchTemplateId;
    if (!id) {
      throw new Error('The fleet has no launch template.');
    }
    const version = (
      await clients.ec2.send(new DescribeLaunchTemplateVersionsCommand({ LaunchTemplateId: id, Versions: ['$Latest'] }))
    ).LaunchTemplateVersions?.[0]?.VersionNumber;
    if (!version) {
      throw new Error('The fleet launch template has no current version.');
    }
    return { id, version: String(version) };
  };
  const reviewedTemplate = await template(await live());
  const oldHosts = async (group: NonNullable<Awaited<ReturnType<typeof live>>>) => {
    const current = await template(group);
    if (JSON.stringify(current) !== JSON.stringify(reviewedTemplate)) {
      throw new Error('The fleet launch template changed. Save a new activation plan.');
    }
    return (group.Instances ?? []).filter(
      i => i.LaunchTemplate?.LaunchTemplateId !== current!.id || i.LaunchTemplate?.Version !== current!.version,
    );
  };
  const alarmNames = fleetAlarmNames(spec.environment, label.version);
  const topicArn = options.artifacts.bootstrap['fleet/alarms-topic-arn'];
  const alarmsReady = async () => {
    const response = await clients.cw.send(
      new DescribeAlarmsCommand({
        AlarmNames: [alarmNames.belowFloor, alarmNames.teeRoutable, alarmNames.teeRoutableCritical],
        AlarmTypes: ['MetricAlarm', 'CompositeAlarm'],
      }),
    );
    const floor = response.MetricAlarms?.find(alarm => alarm.AlarmName === alarmNames.belowFloor);
    const routable = response.MetricAlarms?.find(alarm => alarm.AlarmName === alarmNames.teeRoutable);
    const critical = response.CompositeAlarms?.find(alarm => alarm.AlarmName === alarmNames.teeRoutableCritical);
    return (
      floor?.Threshold === min &&
      floor.ActionsEnabled === true &&
      floor.AlarmActions?.includes(topicArn) === true &&
      routable?.Threshold === 1 &&
      routable.ActionsEnabled === true &&
      routable.AlarmActions?.includes(topicArn) === true &&
      routable.EvaluationPeriods === Number(options.artifacts.bootstrap['fleet/alert-tee-unavailable-minutes']) &&
      critical?.AlarmRule ===
        `ALARM("${alarmNames.teeRoutable}") AND OK("oxide-otel-collector-heartbeat-${spec.environment}")`
    );
  };
  const healthy = async () => {
    const group = await live();
    if (!group) {
      return false;
    }
    return (
      group.MinSize === min &&
      (group.DesiredCapacity ?? 0) >= min &&
      (await oldHosts(group)).length === 0 &&
      (group.Instances ?? []).filter(i => i.LifecycleState === 'InService' && i.HealthStatus === 'Healthy').length >=
        min &&
      (await routableInstanceCount(
        clients.cloudMap,
        options.artifacts.bootstrap['fleet/cloudmap-namespace-name'],
        names.cloudMapService,
      )) >= min
    );
  };
  const capacity = resources.add({
    declaration: {
      id: `${prefix}/fleet-ready`,
      kind: 'service',
      phase: 'approve-pcr0',
      operation: 'converge',
      dependencies: [renounce, gas, teeRegistryDeploy],
      inputs: {
        name: names.asg,
        min,
        launchTemplate: reviewedTemplate,
        artifacts: options.artifacts.versions.get(label.version)!.ids,
      },
    },
    observe: async () => {
      const group = await live();
      return {
        state: { min: group?.MinSize ?? 0 },
        recoveryStates: [{ min }],
        complete: (await healthy()) && (await alarmsReady()),
        delta: { raiseFloor: min, rollingReplacement: group ? (await oldHosts(group)).map(i => i.InstanceId!) : [] },
      };
    },
    apply: async () => {
      await setFleetCapacity(clients, names.asg, min);
      const group = await live();
      if (!group) {
        throw new Error('The fleet disappeared before activation.');
      }
      if ((await oldHosts(group)).length) {
        const refreshes =
          (await clients.asg.send(new DescribeInstanceRefreshesCommand({ AutoScalingGroupName: names.asg })))
            .InstanceRefreshes ?? [];
        if (!refreshes.some(refresh => ['Pending', 'InProgress', 'Baking'].includes(refresh.Status ?? ''))) {
          await clients.asg.send(
            new StartInstanceRefreshCommand({
              AutoScalingGroupName: names.asg,
              Strategy: 'Rolling',
              Preferences: { MinHealthyPercentage: 100, MaxHealthyPercentage: 200, SkipMatching: true },
            }),
          );
        }
      }
      await ensureFleetFloorAlarm(clients, {
        deploymentEnvName: spec.environment,
        version: label.version,
        asgName: names.asg,
        minCapacity: min,
        topicArn,
      });
      await waitForInService(clients, names.asg, min, 45 * 60, console.log);
      const deadline = Date.now() + 45 * 60 * 1000;
      while (!(await healthy())) {
        if (Date.now() >= deadline) {
          throw new Error('The fleet did not finish registration or its rolling replacement.');
        }
        console.log(`Waiting for ${names.asg} to serve ${min} registered enclaves.`);
        await new Promise(resolve => setTimeout(resolve, 15000));
      }
      await ensureTeeRoutableAlarm(clients, {
        deploymentEnvName: spec.environment,
        version: label.version,
        topicArn,
        teeUnavailableMinutes: Number(options.artifacts.bootstrap['fleet/alert-tee-unavailable-minutes']),
      });
    },
  });
  return { approve, renounce, capacity };
}
