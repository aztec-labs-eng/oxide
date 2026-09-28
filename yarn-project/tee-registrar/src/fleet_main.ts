import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { AutoScalingClient } from '@aws-sdk/client-auto-scaling';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EC2Client } from '@aws-sdk/client-ec2';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { RegistryWriter } from '@oxide/tee-router/registry-writer';
import type { Address, Hex } from 'viem';

import { AwsFleetCloud } from './fleet_aws.js';
import { FleetCoordinator, type ReviewedRelease } from './fleet_coordinator.js';
import { FleetStore } from './fleet_store.js';
import { PortalAdapter } from './portal.js';
import { canResumeL1, registerHost } from './registrar.js';
import { fetchBootAttestation, probeSealedAttestation } from './rpc.js';
import { TokenAdapter } from './token.js';
import { checkedNitroRoot, parseReleaseManifest, verifyHostAttestation } from './verification.js';

interface PinnedObject { bucket: string; key: string; versionId: string; sha256: string }
interface ReleaseSource {
  id: string; asgName: string; manifest: PinnedObject;
  portalDeploymentBlock: string; portalCodeHash: string; l2Artifact: PinnedObject;
}
interface RuntimeRelease extends ReviewedRelease {
  portalDeploymentBlock: bigint; portalCodeHash: Hex; l2ArtifactPath: string; l2ArtifactSha256: string;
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

async function pinnedObject(s3: S3Client, object: PinnedObject): Promise<Buffer> {
  if (!object.bucket || !object.key || !object.versionId || !/^[a-f0-9]{64}$/.test(object.sha256)) {
    throw new Error('release object must be pinned by S3 version and SHA256');
  }
  const response = await s3.send(new GetObjectCommand({
    Bucket: object.bucket, Key: object.key, VersionId: object.versionId,
  }));
  if (!response.Body) throw new Error(`pinned release object ${object.key} is empty`);
  const bytes = Buffer.from(await response.Body.transformToByteArray());
  if (createHash('sha256').update(bytes).digest('hex') !== object.sha256) {
    throw new Error(`pinned release object ${object.key} has unexpected SHA256`);
  }
  return bytes;
}

function eventInstanceId(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const event = JSON.parse(body) as { detail?: { EC2InstanceId?: string } };
    const id = event.detail?.EC2InstanceId;
    return id && /^i-[0-9a-f]+$/.test(id) ? id : undefined;
  } catch { return undefined; }
}

async function main(): Promise<void> {
  const s3 = new S3Client({});
  const rootPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../certs/aws-nitro-root-g1.pem');
  const trustedRoot = checkedNitroRoot(readFileSync(rootPath));
  const sources = JSON.parse(required('OXIDE_FLEET_RELEASES_JSON')) as ReleaseSource[];
  if (!Array.isArray(sources) || sources.length === 0) throw new Error('no reviewed fleet releases configured');
  const artifactDir = await mkdtemp(path.join(tmpdir(), 'oxide-tee-artifacts-'));
  const releases = new Map<string, RuntimeRelease>();
  const groups = new Map<string, string>();
  for (const source of sources) {
    if (!/^[a-z0-9][a-z0-9-]{2,30}$/.test(source.id) || !source.asgName ||
        !/^[0-9]+$/.test(source.portalDeploymentBlock) ||
        !/^0x[0-9a-fA-F]{64}$/.test(source.portalCodeHash) ||
        releases.has(source.id) || groups.has(source.asgName)) {
      throw new Error('invalid or duplicate reviewed fleet release');
    }
    const manifest = parseReleaseManifest(await pinnedObject(s3, source.manifest), source.manifest.sha256);
    const artifact = await pinnedObject(s3, source.l2Artifact);
    const l2ArtifactPath = path.join(artifactDir, `${source.id}-token.json`);
    await writeFile(l2ArtifactPath, artifact, { mode: 0o600, flag: 'wx' });
    releases.set(source.id, {
      id: source.id, asgName: source.asgName, manifest, manifestSha256: source.manifest.sha256,
      portalDeploymentBlock: BigInt(source.portalDeploymentBlock),
      portalCodeHash: source.portalCodeHash as Hex, l2ArtifactPath,
      l2ArtifactSha256: source.l2Artifact.sha256,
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
  const coordinator = new FleetCoordinator({
    cloud, store, registry, releases, owner: randomUUID(), proxyPort, leaseMs, drainMs, routerViewMs, log,
    host: url => ({
      fetchAttestation: () => fetchBootAttestation(url),
      probeSealed: attestation => probeSealedAttestation(url, attestation),
    }),
    verify: (attestation, release) => verifyHostAttestation(attestation, release.manifest, trustedRoot),
    canResumeL1: async (release, instance, verified, jobs) => {
      const config = releases.get(release.id)!;
      const portal = new PortalAdapter(
        required('L1_RPC_URL'), required('L1_PRIVATE_KEY') as Hex,
        release.manifest.bridgeContext.PORTAL_ADDRESS as Address,
        config.portalDeploymentBlock, config.portalCodeHash,
      );
      const [job, binding] = await Promise.all([
        jobs.load(instance.instanceId, verified.teeAddress), portal.getBinding(verified.teeAddress),
      ]);
      return canResumeL1(job, binding, verified, { instanceId: instance.instanceId,
        releaseId: release.id, manifestSha256: release.manifestSha256, manifest: release.manifest });
    },
    register: async (release, instance, host, jobs) => {
      const config = releases.get(release.id)!;
      const portal = new PortalAdapter(
        required('L1_RPC_URL'), required('L1_PRIVATE_KEY') as Hex,
        release.manifest.bridgeContext.PORTAL_ADDRESS as Address,
        config.portalDeploymentBlock, config.portalCodeHash,
      );
      const token = await TokenAdapter.create({
        nodeUrl: required('AZTEC_NODE_URL'), tokenAddress: release.manifest.bridgeContext.L2_TOKEN_ADDRESS,
        artifactPath: config.l2ArtifactPath, artifactSha256: config.l2ArtifactSha256,
        operatorSecret: required('AZTEC_OPERATOR_SECRET'), operatorSalt: required('AZTEC_OPERATOR_SALT'),
      });
      try {
        return await registerHost({ instanceId: instance.instanceId, releaseId: release.id,
          manifestSha256: release.manifestSha256, manifest: release.manifest },
        { host, portal, token, store: jobs,
          verify: attestation => verifyHostAttestation(attestation, release.manifest, trustedRoot),
          onPhase: (phase, durationMs) => log('registration phase', {
            instanceId: instance.instanceId, releaseId: release.id, phase, durationMs,
          }) });
      } finally { await token.close(); }
    },
  });

  let lastScan = 0;
  let lastQueue = 0;
  let stopping = false;
  const queue = new SQSClient({});
  const queueUrl = required('OXIDE_FLEET_QUEUE_URL');
  const health = createServer((req, res) => {
    if (req.url !== '/health') { res.writeHead(404).end(); return; }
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
      const StuckJobs = rows.filter(row =>
        (row.phase === 'REGISTERING' && at - (row.phaseUpdatedAt ?? at) > 45 * 60_000) ||
        (row.phase === 'HOOK_COMPLETE' && at - (row.phaseUpdatedAt ?? at) > 5 * 60_000) ||
        (row.phase === 'DRAINING' && row.drainDeadlineAt !== undefined &&
          at > row.drainDeadlineAt + routerViewMs + 60_000)).length;
      const ExpiringLeases = rows.filter(row => row.phase === 'READY' &&
        at - (row.lastProbeAt ?? 0) > leaseMs / 2).length;
      const HostsWithoutRoutableIdentity = instances.filter(instance => {
        if (instance.lifecycle !== 'InService') return false;
        const row = byId.get(instance.instanceId);
        return row?.phase !== 'READY' || row.releaseId !== instance.releaseId ||
          at - (row.lastProbeAt ?? 0) >= leaseMs;
      }).length;
      console.log(JSON.stringify({
        _aws: { Timestamp: at, CloudWatchMetrics: [{ Namespace: 'Oxide/TeeFleet',
          Dimensions: [['Service']], Metrics: ['StuckJobs', 'ExpiringLeases', 'HostsWithoutRoutableIdentity']
            .map(Name => ({ Name, Unit: 'Count' })) }] },
        Service: 'registrar', StuckJobs, ExpiringLeases, HostsWithoutRoutableIdentity,
      }));
      log('fleet scan complete', { durationMs: Date.now() - scanStartedAt,
        hosts: instances.length, claims: rows.length });
    }
    catch (error) { log('fleet scan failed', { error: String(error) }); }
  };
  void scan();
  const scanTimer = setInterval(() => void scan(), 20_000);
  const stop = () => { stopping = true; clearInterval(scanTimer); health.close(); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  while (!stopping) {
    try {
      const page = await queue.send(new ReceiveMessageCommand({
        QueueUrl: queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 20, VisibilityTimeout: 120,
      }));
      lastQueue = Date.now();
      await Promise.all((page.Messages ?? []).map(async message => {
        if (!message.ReceiptHandle) return;
        const instanceId = eventInstanceId(message.Body);
        if (!instanceId) { log('invalid lifecycle event', { messageId: message.MessageId }); return; }
        const visibility = setInterval(() => {
          void queue.send(new ChangeMessageVisibilityCommand({
            QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle, VisibilityTimeout: 120,
          })).catch(error => log('event visibility extension failed', { error: String(error) }));
        }, 60_000);
        try {
          if (await coordinator.process(instanceId)) {
            await queue.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }));
          }
        } catch (error) { log('lifecycle event failed', { instanceId, error: String(error) }); }
        finally { clearInterval(visibility); }
      }));
    } catch (error) { log('queue poll failed', { error: String(error) }); }
  }
}

main().catch(error => { console.error(`tee-fleet: ${String(error)}`); process.exitCode = 1; });
