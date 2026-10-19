import { RegistryWriter } from '@oxide/tee-router/registry-writer';
import { initTelemetry } from '@oxide/telemetry';

import { AutoScalingClient } from '@aws-sdk/client-auto-scaling';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EC2Client } from '@aws-sdk/client-ec2';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Address, type Hex, createPublicClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { AwsFleetCloud } from './fleet_aws.js';
import { FleetCoordinator, type ReviewedRelease } from './fleet_coordinator.js';
import { FleetStore } from './fleet_store.js';
import { L1SenderLock } from './l1_lock.js';
import { L2MessageAdapter } from './l2.js';
import { canResumeL1, registerHost } from './registrar.js';
import { RegistrarTelemetry } from './registrar_telemetry.js';
import { fetchBootAttestation, probeSealedAttestation } from './rpc.js';
import { TeeRegistryAdapter, type TeeRegistryConfig } from './tee_registry.js';
import { checkedNitroRoot, deploymentEnvironment, parseHostRelease, verifyHostAttestation } from './verification.js';

interface PinnedObject {
  path: string;
  sha256: string;
}
// One host pool of the fleet. Every pool registers on the fleet's one TeeRegistry, which the deployer read from the
// fleet's bridge factory.
interface ReleaseSource {
  id: string;
  asgName: string;
  hostRelease: PinnedObject;
  teeRegistry: { address: string; deploymentBlock: string; codeHash: string; l1ChainId: number; rollupVersion: string };
}
interface RuntimeRelease extends ReviewedRelease {
  teeRegistry: TeeRegistryConfig;
}

const registryKey = (r: TeeRegistryConfig) =>
  `${r.l1ChainId}:${r.address}:${r.deploymentBlock}:${r.codeHash}:${r.rollupVersion}`;

function registryConfig(value: ReleaseSource['teeRegistry']): TeeRegistryConfig {
  if (
    !/^0x[0-9a-fA-F]{40}$/.test(value?.address ?? '') ||
    !/^[1-9][0-9]*$/.test(value.deploymentBlock ?? '') ||
    !/^0x[0-9a-fA-F]{64}$/.test(value.codeHash ?? '') ||
    !Number.isSafeInteger(value.l1ChainId) ||
    value.l1ChainId <= 0 ||
    !/^(0|[1-9][0-9]*)$/.test(value.rollupVersion ?? '')
  ) {
    throw new Error('invalid fleet TeeRegistry');
  }
  return {
    address: value.address.toLowerCase() as Address,
    deploymentBlock: BigInt(value.deploymentBlock),
    codeHash: value.codeHash.toLowerCase() as Hex,
    l1ChainId: value.l1ChainId,
    rollupVersion: value.rollupVersion,
  };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function int(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`invalid ${name}`);
  return value;
}

async function pinnedObject(s3: S3Client, bucket: string, prefix: string, object: PinnedObject): Promise<Buffer> {
  if (!object.path?.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(object.sha256)) {
    throw new Error('release object must have a catalog path and SHA256');
  }
  const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: object.path }));
  if (!response.Body) throw new Error(`pinned release object ${object.path} is empty`);
  const bytes = Buffer.from(await response.Body.transformToByteArray());
  if (createHash('sha256').update(bytes).digest('hex') !== object.sha256) {
    throw new Error(`pinned release object ${object.path} has unexpected SHA256`);
  }
  return bytes;
}

function eventInstanceId(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const event = JSON.parse(body) as { detail?: { EC2InstanceId?: string } };
    const id = event.detail?.EC2InstanceId;
    return id && /^i-[0-9a-f]+$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

// The final telemetry flush on shutdown gets a short deadline, so a stalled exporter cannot block exit.
const TELEMETRY_STOP_MS = 5_000;

async function main(): Promise<void> {
  // The endpoint arrives through OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, set by the deploy. Locally nothing is set
  // and telemetry is a no-op. The collector inserts the deployment environment.
  const telemetryClient = await initTelemetry({
    serviceName: 'oxide-tee-registrar',
    serviceVersion: process.env.OXIDE_FLEET_VERSION,
  });
  const telemetry = new RegistrarTelemetry(telemetryClient);
  const s3 = new S3Client({});
  const environment = deploymentEnvironment();
  const bucket = required('OXIDE_CATALOG_BUCKET');
  const prefix = required('OXIDE_CATALOG_PREFIX');
  if (!/^[A-Za-z0-9/._-]+\/$/.test(prefix) || prefix.includes('..')) throw new Error('invalid catalog prefix');
  const rootPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../certs/aws-nitro-root-g1.pem');
  const trustedRoot = checkedNitroRoot(readFileSync(rootPath));
  const sources = JSON.parse(required('OXIDE_FLEET_RELEASES_JSON')) as ReleaseSource[];
  if (!Array.isArray(sources) || sources.length === 0) throw new Error('no reviewed fleet releases configured');
  const releases = new Map<string, RuntimeRelease>();
  const groups = new Map<string, string>();
  for (const source of sources) {
    if (
      !/^[a-z0-9][a-z0-9-]{2,30}$/.test(source.id) ||
      !source.asgName ||
      releases.has(source.id) ||
      groups.has(source.asgName)
    ) {
      throw new Error('invalid or duplicate reviewed fleet release');
    }
    const hostRelease = parseHostRelease(
      await pinnedObject(s3, bucket, prefix, source.hostRelease),
      source.hostRelease.sha256,
      environment,
      prefix,
    );
    const teeRegistry = registryConfig(source.teeRegistry);
    if (hostRelease.hostReleaseId !== source.id) {
      throw new Error('host release and fleet release ID disagree');
    }
    const first = [...releases.values()][0]?.teeRegistry;
    if (first && registryKey(first) !== registryKey(teeRegistry)) {
      throw new Error('fleet releases name different TeeRegistries');
    }
    releases.set(source.id, {
      id: source.id,
      asgName: source.asgName,
      hostRelease,
      hostReleaseSha256: source.hostRelease.sha256,
      teeRegistry,
    });
    groups.set(source.asgName, source.id);
  }

  const db = new DynamoDBClient({});
  const cloud = new AwsFleetCloud(new AutoScalingClient({}), new EC2Client({}), groups);
  const store = new FleetStore(db, required('OXIDE_FLEET_CLAIM_TABLE'), required('OXIDE_FLEET_JOB_TABLE'));
  const registry = new RegistryWriter(db, required('OXIDE_FLEET_REGISTRY_TABLE'), required('OXIDE_FLEET_CLAIM_TABLE'));
  const proxyPort = int('OXIDE_FLEET_HOST_PROXY_PORT', 3000, 1, 65535);
  const leaseMs = int('OXIDE_FLEET_LEASE_MS', 90_000, 5_000, 300_000);
  const drainMs = int('OXIDE_FLEET_DRAIN_MS', 120_000, 1_000, 240_000);
  const routerViewMs = int('OXIDE_FLEET_ROUTER_VIEW_MS', 25_000, 1_000, 60_000);
  const log = (message: string, fields: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ at: new Date().toISOString(), message, ...fields }));
  const owner = randomUUID();
  const l1Sender = privateKeyToAccount(required('L1_PRIVATE_KEY') as Hex).address;
  const l1 = createPublicClient({ transport: http(required('L1_RPC_URL')) });
  telemetry.observeL1Balance(() => l1.getBalance({ address: l1Sender }));
  const l1Lock = new L1SenderLock(db, required('OXIDE_FLEET_L1_LOCK_TABLE'), l1Sender, owner, {}, Date.now, log);
  const coordinator = new FleetCoordinator({
    cloud,
    store,
    registry,
    releases,
    owner,
    proxyPort,
    leaseMs,
    drainMs,
    routerViewMs,
    log,
    host: url => ({
      fetchAttestation: () => fetchBootAttestation(url),
      probeSealed: attestation => probeSealedAttestation(url, attestation),
    }),
    verify: (attestation, release, check) =>
      verifyHostAttestation(attestation, release.hostRelease, trustedRoot, check),
    canResumeL1: async (release, instance, verified, jobs) => {
      const config = releases.get(release.id)!;
      const registry = new TeeRegistryAdapter(
        required('L1_RPC_URL'),
        required('L1_PRIVATE_KEY') as Hex,
        config.teeRegistry,
      );
      const [job, binding] = await Promise.all([
        jobs.load(instance.instanceId, verified.teeAddress),
        registry.getBinding(verified.teeAddress),
      ]);
      return canResumeL1(job, binding, verified, {
        instanceId: instance.instanceId,
        releaseId: release.id,
        hostReleaseSha256: release.hostReleaseSha256,
        hostRelease: release.hostRelease,
      });
    },
    register: async (release, instance, host, jobs) => {
      const config = releases.get(release.id)!;
      const registry = new TeeRegistryAdapter(
        required('L1_RPC_URL'),
        required('L1_PRIVATE_KEY') as Hex,
        config.teeRegistry,
        () => l1Lock.assertHeld(),
      );
      const l2 = new L2MessageAdapter(
        required('AZTEC_NODE_URL'),
        config.teeRegistry.l1ChainId,
        config.teeRegistry.rollupVersion,
      );
      return await registerHost(
        {
          instanceId: instance.instanceId,
          releaseId: release.id,
          hostReleaseSha256: release.hostReleaseSha256,
          hostRelease: release.hostRelease,
        },
        {
          host,
          registry,
          l2,
          store: jobs,
          l1Lock,
          verify: attestation => verifyHostAttestation(attestation, release.hostRelease, trustedRoot),
          onPhase: (phase, durationMs) =>
            log('registration phase', {
              instanceId: instance.instanceId,
              releaseId: release.id,
              phase,
              durationMs,
            }),
        },
      );
    },
  });

  let lastScan = 0;
  let lastQueue = 0;
  let stopping = false;
  const queue = new SQSClient({});
  const queueUrl = required('OXIDE_FLEET_QUEUE_URL');
  const health = createServer((req, res) => {
    if (req.url !== '/health') {
      res.writeHead(404).end();
      return;
    }
    const ready = Date.now() - lastScan < 90_000 && Date.now() - lastQueue < 90_000;
    res.writeHead(ready ? 200 : 503).end(ready ? 'ok' : 'stale');
  });
  health.listen(int('OXIDE_FLEET_HEALTH_PORT', 8081, 1, 65535), '0.0.0.0');
  const scan = async () => {
    const scanStartedAt = Date.now();
    try {
      await coordinator.reconcile();
      lastScan = Date.now();
      const [instances, rows] = await Promise.all([cloud.list(), store.list()]);
      const at = Date.now();
      const byId = new Map(rows.map(row => [row.instanceId, row]));
      const stuckJobs = rows.filter(
        row =>
          (row.phase === 'REGISTERING' && at - (row.phaseUpdatedAt ?? at) > 45 * 60_000) ||
          (row.phase === 'HOOK_COMPLETE' && at - (row.phaseUpdatedAt ?? at) > 5 * 60_000) ||
          (row.phase === 'DRAINING' &&
            row.drainDeadlineAt !== undefined &&
            at > row.drainDeadlineAt + routerViewMs + 60_000),
      ).length;
      const expiringLeases = rows.filter(
        row => row.phase === 'READY' && at - (row.lastProbeAt ?? 0) > leaseMs / 2,
      ).length;
      const hostsWithoutRoutableIdentity = instances.filter(instance => {
        if (instance.lifecycle !== 'InService') return false;
        const row = byId.get(instance.instanceId);
        return row?.phase !== 'READY' || row.releaseId !== instance.releaseId || at - (row.lastProbeAt ?? 0) >= leaseMs;
      }).length;
      telemetry.fleetScanned({ stuckJobs, expiringLeases, hostsWithoutRoutableIdentity });
      log('fleet scan complete', {
        durationMs: Date.now() - scanStartedAt,
        hosts: instances.length,
        claims: rows.length,
      });
    } catch (error) {
      log('fleet scan failed', { error: String(error) });
    }
  };
  void scan();
  const scanTimer = setInterval(() => void scan(), 20_000);
  const stop = () => {
    stopping = true;
    clearInterval(scanTimer);
    health.close();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  while (!stopping) {
    try {
      const page = await queue.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 20,
          VisibilityTimeout: 120,
        }),
      );
      lastQueue = Date.now();
      await Promise.all(
        (page.Messages ?? []).map(async message => {
          if (!message.ReceiptHandle) return;
          const instanceId = eventInstanceId(message.Body);
          if (!instanceId) {
            log('invalid lifecycle event', { messageId: message.MessageId });
            return;
          }
          const visibility = setInterval(() => {
            void queue
              .send(
                new ChangeMessageVisibilityCommand({
                  QueueUrl: queueUrl,
                  ReceiptHandle: message.ReceiptHandle,
                  VisibilityTimeout: 120,
                }),
              )
              .catch(error => log('event visibility extension failed', { error: String(error) }));
          }, 60_000);
          try {
            if (await coordinator.process(instanceId)) {
              await queue.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }));
            }
          } catch (error) {
            log('lifecycle event failed', { instanceId, error: String(error) });
          } finally {
            clearInterval(visibility);
          }
        }),
      );
    } catch (error) {
      log('queue poll failed', { error: String(error) });
    }
  }
  await Promise.race([
    telemetryClient.stop(),
    new Promise<void>(resolve => setTimeout(resolve, TELEMETRY_STOP_MS).unref()),
  ]);
}

main().catch(error => {
  console.error(`tee-fleet: ${String(error)}`);
  process.exitCode = 1;
});
