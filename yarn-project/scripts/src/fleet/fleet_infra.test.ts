import type { FleetShared } from '@oxide/deploy-lib/state.js';

import {
  CreateListenerCommand,
  DeleteListenerCommand,
  DescribeListenersCommand,
  type ElasticLoadBalancingV2Client,
  ModifyListenerCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import {
  CreateFunctionCommand,
  GetFunctionCommand,
  type LambdaClient,
  UpdateFunctionConfigurationCommand,
} from '@aws-sdk/client-lambda';
import {
  ChangeResourceRecordSetsCommand,
  ListResourceRecordSetsCommand,
  type Route53Client,
} from '@aws-sdk/client-route-53';
import { describe, expect, jest, test } from '@jest/globals';

import {
  type FleetClients,
  deleteFleetDnsRecord,
  enforceAlbHttpsOnly,
  ensureAlbListeners,
  ensureRegistrarLambda,
  resolveFleetHttpsConfig,
} from './fleet_infra.js';

function elbClient(listeners: Array<{ Port: number; ListenerArn: string }>) {
  const send = jest.fn((command: unknown): Promise<Record<string, unknown>> => {
    if (command instanceof DescribeListenersCommand) {
      return Promise.resolve({ Listeners: listeners });
    }
    return Promise.resolve({});
  });
  return { client: { send } as unknown as ElasticLoadBalancingV2Client, send };
}

describe('resolveFleetHttpsConfig', () => {
  test('returns a complete normalized HTTPS capability', () => {
    const shared = {
      certificateArn: ' arn:aws:acm:us-east-1:123:certificate/abc ',
      hostedZoneId: ' Z123 ',
      domainName: 'staging.oxide.zk.money.',
    } as FleetShared;

    expect(resolveFleetHttpsConfig(shared, 'v4', true)).toEqual({
      certificateArn: 'arn:aws:acm:us-east-1:123:certificate/abc',
      hostedZoneId: 'Z123',
      domainName: 'staging.oxide.zk.money',
      hostname: 'v4.staging.oxide.zk.money',
    });
  });

  test('rejects a partial config before any AWS mutation', () => {
    const shared = { certificateArn: 'arn:certificate' } as FleetShared;
    expect(() => resolveFleetHttpsConfig(shared, 'v4', false)).toThrow(/incomplete fleet HTTPS configuration/);
  });

  test('requires HTTPS for configured deployment envs but permits the dev fallback', () => {
    expect(resolveFleetHttpsConfig({} as FleetShared, 'v4', false)).toBeUndefined();
    expect(() => resolveFleetHttpsConfig({} as FleetShared, 'v4', true)).toThrow(/required/);
  });
});

describe('ALB listener convergence', () => {
  test('updates the certificate and forward action on an existing HTTPS listener', async () => {
    const { client, send } = elbClient([
      { Port: 80, ListenerArn: 'http-listener' },
      { Port: 443, ListenerArn: 'https-listener' },
    ]);

    await ensureAlbListeners(client, 'alb', 'target-group', 'new-certificate');

    const modifications = send.mock.calls
      .map(([command]) => command)
      .filter(command => command instanceof ModifyListenerCommand);
    expect(modifications).toHaveLength(1);
    expect((modifications[0] as ModifyListenerCommand).input).toMatchObject({
      ListenerArn: 'https-listener',
      Certificates: [{ CertificateArn: 'new-certificate' }],
      DefaultActions: [{ Type: 'forward', TargetGroupArn: 'target-group' }],
    });
  });

  test('restores HTTP forwarding and removes HTTPS when the capability is absent', async () => {
    const { client, send } = elbClient([
      { Port: 80, ListenerArn: 'http-listener' },
      { Port: 443, ListenerArn: 'https-listener' },
    ]);

    await ensureAlbListeners(client, 'alb', 'target-group');

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          ListenerArn: 'http-listener',
          DefaultActions: [{ Type: 'forward', TargetGroupArn: 'target-group' }],
        },
      }),
    );
    expect(send.mock.calls.some(([command]) => command instanceof DeleteListenerCommand)).toBe(true);
  });

  test('creates both reachable listeners for a new HTTPS ALB', async () => {
    const { client, send } = elbClient([]);
    await ensureAlbListeners(client, 'alb', 'target-group', 'certificate');

    const creates = send.mock.calls
      .map(([command]) => command)
      .filter(command => command instanceof CreateListenerCommand)
      .map(command => command.input.Port);
    expect(creates).toEqual([80, 443]);
  });

  test('locks down plaintext only in the explicit finalization step', async () => {
    const { client, send } = elbClient([{ Port: 80, ListenerArn: 'http-listener' }]);
    await enforceAlbHttpsOnly(client, 'alb');

    const modification = send.mock.calls
      .map(([command]) => command)
      .find(command => command instanceof ModifyListenerCommand);
    expect((modification as ModifyListenerCommand).input.DefaultActions).toEqual([
      {
        Type: 'fixed-response',
        FixedResponseConfig: {
          StatusCode: '403',
          ContentType: 'application/json',
          MessageBody: '{"error":"https-required"}',
        },
      },
    ]);
  });
});

describe('deleteFleetDnsRecord', () => {
  test('is a no-op when the record is already absent', async () => {
    const send = jest.fn((command: unknown): Promise<Record<string, unknown>> => {
      expect(command).toBeInstanceOf(ListResourceRecordSetsCommand);
      return Promise.resolve({ ResourceRecordSets: [] });
    });
    const clients = { route53: { send } as unknown as Route53Client } as FleetClients;

    await expect(deleteFleetDnsRecord(clients, { hostedZoneId: 'Z123', hostname: 'v4.oxide.zk.money' })).resolves.toBe(
      false,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('deletes the exact record returned by Route 53', async () => {
    const record = {
      Name: 'v4.oxide.zk.money.',
      Type: 'A' as const,
      AliasTarget: { DNSName: 'alb.example', HostedZoneId: 'ZALB', EvaluateTargetHealth: false },
    };
    const send = jest.fn((command: unknown): Promise<Record<string, unknown>> => {
      if (command instanceof ListResourceRecordSetsCommand) {
        return Promise.resolve({ ResourceRecordSets: [record] });
      }
      return Promise.resolve({});
    });
    const clients = { route53: { send } as unknown as Route53Client } as FleetClients;

    await expect(deleteFleetDnsRecord(clients, { hostedZoneId: 'Z123', hostname: 'v4.oxide.zk.money' })).resolves.toBe(
      true,
    );
    const deletion = send.mock.calls
      .map(([command]) => command)
      .find(command => command instanceof ChangeResourceRecordSetsCommand);
    expect((deletion as ChangeResourceRecordSetsCommand).input.ChangeBatch?.Changes).toEqual([
      { Action: 'DELETE', ResourceRecordSet: record },
    ]);
  });
});

describe('ensureRegistrarLambda', () => {
  const opts = {
    name: 'oxide-registrar-v2',
    image: 'registrar:new',
    roleArn: 'arn:aws:iam::1:role/registrar',
    deploymentEnvName: 'staging',
    version: 'v2',
    cloudMapServiceId: 'srv-1',
    subnetIds: ['subnet-a', 'subnet-b'],
    securityGroupId: 'sg-1',
    otelCollectorEndpoint: 'http://otel:4318',
    l1PriorityFeeGwei: undefined,
  };
  const baseVariables = {
    OXIDE_DEPLOYMENT_ENV: 'staging',
    OXIDE_VERSION: 'v2',
    OXIDE_CLOUDMAP_SERVICE_ID: 'srv-1',
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://otel:4318',
    HOME: '/tmp',
    CRS_PATH: '/tmp/.bb-crs',
  };

  function lambdaClient(existing?: { image: string; variables: Record<string, string> }) {
    let live = existing;
    const send = jest.fn((command: unknown): Promise<Record<string, unknown>> => {
      if (command instanceof GetFunctionCommand) {
        if (!live) {
          return Promise.reject(new Error('ResourceNotFoundException'));
        }
        return Promise.resolve({
          Code: { ImageUri: live.image },
          Configuration: {
            FunctionArn: 'arn:aws:lambda:us-east-1:1:function:oxide-registrar-v2',
            State: 'Active',
            LastUpdateStatus: 'Successful',
            VpcConfig: { SubnetIds: opts.subnetIds, SecurityGroupIds: [opts.securityGroupId] },
            Environment: { Variables: live.variables },
          },
        });
      }
      if (command instanceof CreateFunctionCommand) {
        live = { image: command.input.Code?.ImageUri ?? '', variables: command.input.Environment?.Variables ?? {} };
        return Promise.resolve({ FunctionArn: 'arn:aws:lambda:us-east-1:1:function:oxide-registrar-v2' });
      }
      return Promise.resolve({});
    });
    return { clients: { lambda: { send } as unknown as LambdaClient } as FleetClients, send };
  }

  function sentEnvironment(
    send: jest.Mock,
    kind: typeof CreateFunctionCommand | typeof UpdateFunctionConfigurationCommand,
  ) {
    const commands = send.mock.calls.map(([command]) => command).filter(command => command instanceof kind);
    expect(commands).toHaveLength(1);
    return (commands[0] as CreateFunctionCommand | UpdateFunctionConfigurationCommand).input.Environment?.Variables;
  }

  test('carries the priority fee override through a real update', async () => {
    const { clients, send } = lambdaClient({ image: 'registrar:old', variables: baseVariables });

    await ensureRegistrarLambda(clients, { ...opts, l1PriorityFeeGwei: '0.05' });

    expect(sentEnvironment(send, UpdateFunctionConfigurationCommand)).toEqual({
      ...baseVariables,
      OXIDE_L1_PRIORITY_FEE_GWEI: '0.05',
    });
  });

  test('removes a stale priority fee override when the deploy environment does not set one', async () => {
    const { clients, send } = lambdaClient({
      image: opts.image,
      variables: { ...baseVariables, OXIDE_L1_PRIORITY_FEE_GWEI: '0.05' },
    });

    await ensureRegistrarLambda(clients, opts);

    expect(sentEnvironment(send, UpdateFunctionConfigurationCommand)).toEqual(baseVariables);
  });

  test('skips the update when the image, wiring and environment already match', async () => {
    const { clients, send } = lambdaClient({
      image: opts.image,
      variables: { ...baseVariables, OXIDE_L1_PRIORITY_FEE_GWEI: '0.05' },
    });

    await ensureRegistrarLambda(clients, { ...opts, l1PriorityFeeGwei: '0.05' });

    expect(send.mock.calls.some(([command]) => command instanceof UpdateFunctionConfigurationCommand)).toBe(false);
  });

  test('creates the function without the variable when the override is unset', async () => {
    const { clients, send } = lambdaClient();

    await ensureRegistrarLambda(clients, opts);

    expect(sentEnvironment(send, CreateFunctionCommand)).toEqual(baseVariables);
  });
});
